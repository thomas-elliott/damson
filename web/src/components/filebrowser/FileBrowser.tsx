import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useDropzone } from "react-dropzone";
import { Check, Download, FolderTree, Package } from "lucide-react";

import {
  buildFileTree,
  Button,
  DropOverlay,
  ErrorState,
  Toolbar,
  cn,
  countFiles,
  FileBrowserList,
  FileBrowserToolbar,
  FileCard,
  FileDetailPanel,
  FileSelectionBar,
  FileTreeSidebar,
  flattenFiles,
  FolderCard,
  IconButton,
  LoadingState,
  loneRootPath,
  nodesAtPath,
  pathKey,
  type FileBrowserView,
  type FileNode,
  type FilePlayback,
  type FileType,
  type FlatFile,
  type FolderNode,
  typeCounts,
} from "@/design-system";
import { useNotifications } from "@/components/notifications/NotificationProvider";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/design-system/primitives";
import { isArchiveFile, packFile, packPathConflict, type PackFile } from "@/lib/packFiles";
import { downloadPack } from "@/lib/packUpload";
import { useAssetDetail, useVersionFiles, type AssetFileView } from "@/hooks/useDataQueries";
import { useCreateSubsetVersion, useRequeueFilePreview } from "@/hooks/useMutations";
import { useKeyboardShortcuts, type KeyBinding } from "@/hooks/useKeyboardShortcuts";
import { useSavedFlash } from "@/hooks/useSavedFlash";

import { PackEditList } from "./PackEditList";
import { FilePreviewPane } from "./FilePreviewPane";
import { downloadFile, useFileThumbUrl } from "./useFileObjectUrl";
import { useSoundPreview } from "./useSoundPreview";

// Flat search/filter results are capped so a pathological pack can't render
// tens of thousands of cards. Folder navigation is naturally bounded by the
// tree, so only results mode needs the guard. The cap is surfaced in the UI.
const RESULTS_CAP = 300;

/**
 * The files of one asset: folder tree, file grid or list, and file detail. It
 * fills its container, and below 768px of container width the tree becomes a
 * drawer. The file detail lies over the right 380px of the nearest positioned
 * ancestor, or all of it on a narrow screen, so opening one never moves the
 * listing.
 */
export function FileBrowser({
  assetId,
  initialVersionId,
  onExit,
  onStepPackage,
  onPreviewOpenChange,
}: {
  assetId: number;
  initialVersionId?: number;
  /** Escape at the top of the pack, with nothing open and no edit in progress, leaves the browser. */
  onExit?: () => void;
  /** The arrow keys step to the previous or next package while no file is open and no edit is in progress. */
  onStepPackage?: (delta: -1 | 1) => void;
  /** Reports whether a file is open, so the page can hide what it covers. */
  onPreviewOpenChange?: (open: boolean) => void;
}) {
  const { data: asset, loading, reload } = useAssetDetail(assetId);
  const { startPackUpload, cancelUpload, notify } = useNotifications();
  const [versionId, setVersionId] = useState<number | null>(initialVersionId ?? null);
  const historical = versionId != null && versionId !== asset?.current_version_id;
  const versionFiles = useVersionFiles(assetId, historical ? versionId : null);
  const activeVersion = asset?.versions.find(
    (v) => v.id === (versionId ?? asset?.current_version_id),
  );
  const customPack = asset?.versions.some((v) => v.package_kind === "custom");
  const [draft, setDraft] = useState<{
    base: number;
    files: AssetFileView[];
    additions: PackFile[];
    removals: Set<number>;
  } | null>(null);
  const [uploadId, setUploadId] = useState<string>();
  const [editError, setEditError] = useState<string>();
  const [downloading, setDownloading] = useState(false);
  const savedFiles = draft?.files ?? (historical ? versionFiles.data : asset?.files);
  const additions = draft?.additions;

  // Null until the user navigates: the tree's lone-root path stands in.
  const [chosenPath, setPath] = useState<string[] | null>(null);
  const [treeOpen, setTreeOpen] = useState(false);
  const [view, setView] = useState<FileBrowserView>("grid");
  const [query, setQuery] = useState("");
  const [types, setTypes] = useState<Set<FileType>>(() => new Set());
  const [openKey, setOpenKey] = useState<string | undefined>();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());

  const addedNodes = useMemo(
    () =>
      (additions ?? []).map((entry, index) => ({
        id: -index - 1,
        relative_path: entry.relativePath,
        size_bytes: entry.file.size,
        detected_type: entry.file.type,
      })),
    [additions],
  );
  const tree = useMemo(() => {
    const existingPaths = new Set(savedFiles?.map((file) => file.relative_path));
    return buildFileTree(
      (savedFiles ?? [])
        .map((f) => ({
          id: f.id,
          relative_path: f.relative_path,
          size_bytes: f.size_bytes,
          object_key: f.object_key,
          detected_type: f.detected_type,
          preview_object_key: f.preview_object_key,
          preview_status: f.preview_status,
          preview_error: f.preview_error,
        }))
        .concat(
          addedNodes
            .filter((node) => !existingPaths.has(node.relative_path))
            .map((node) => ({
              ...node,
              object_key: "",
              preview_object_key: undefined,
              preview_status: undefined,
              preview_error: undefined,
            })),
        ),
    );
  }, [savedFiles, addedNodes]);
  const path = useMemo(() => chosenPath ?? loneRootPath(tree), [chosenPath, tree]);
  const allFiles = useMemo(() => flattenFiles(tree), [tree]);
  const counts = useMemo(() => typeCounts(tree), [tree]);
  const byKey = useMemo(() => {
    const map = new Map<string, FlatFile>();
    for (const file of allFiles) map.set(pathKey(file.dir, file.name), file);
    return map;
  }, [allFiles]);

  const resultsMode = query.trim() !== "" || types.size > 0;
  const targetFolder = resultsMode ? [] : path;
  const {
    rootRef: listingRef,
    getRootProps,
    getInputProps,
    isDragActive,
    open: openAddFiles,
  } = useDropzone({
    noClick: true,
    noKeyboard: true,
    disabled: !draft || !!uploadId,
    onDrop(files) {
      if (!draft || uploadId) return;
      const newFiles = files
        .filter((file) => !isArchiveFile(file))
        .map((file) => packFile(file, targetFolder));
      setDraft({ ...draft, additions: [...draft.additions, ...newFiles] });
      setEditError(
        newFiles.length !== files.length ? "Archives have to be uploaded separately." : undefined,
      );
    },
  });
  const conflict = useMemo(
    () =>
      draft
        ? packPathConflict([
            ...draft.files
              .filter((file) => !draft.removals.has(file.id))
              .map((file) => file.relative_path),
            ...draft.additions.map((file) => file.relativePath),
          ])
        : undefined,
    [draft],
  );

  // The ordered files for the current view — drives the grid/list and the
  // detail-panel prev/next stepping.
  const { folders, listingFiles, truncated } = useMemo(() => {
    if (resultsMode) {
      const q = query.trim().toLowerCase();
      let matches = allFiles;
      if (q) matches = matches.filter((f) => f.name.toLowerCase().includes(q));
      if (types.size > 0) matches = matches.filter((f) => types.has(f.ftype));
      return {
        folders: [] as FolderNode[],
        listingFiles: matches.slice(0, RESULTS_CAP),
        truncated: matches.length > RESULTS_CAP,
      };
    }
    const here = nodesAtPath(tree, path);
    return {
      folders: here.filter((n): n is FolderNode => n.type === "folder"),
      listingFiles: here
        .filter((n): n is FileNode => n.type === "file")
        .map((n) => ({ ...n, dir: path })),
      truncated: false,
    };
  }, [resultsMode, query, types, allFiles, tree, path]);

  const replacements = useMemo(() => {
    if (!addedNodes.length) return [];
    const listed = new Set(listingFiles.map((file) => pathKey(file.dir, file.name)));
    return addedNodes.flatMap((node) => {
      const existing = byKey.get(node.relative_path);
      if (!existing || existing.id === node.id || !listed.has(node.relative_path)) return [];
      return [{ ...existing, id: node.id, size: node.size_bytes }];
    });
  }, [addedNodes, byKey, listingFiles]);
  const openFile = !draft && openKey ? byKey.get(openKey) : undefined;
  const previewOpen = !!openFile;
  useLayoutEffect(() => {
    if (!previewOpen) return;
    onPreviewOpenChange?.(true);
    return () => onPreviewOpenChange?.(false);
  }, [previewOpen, onPreviewOpenChange]);
  const openIndex = openFile
    ? listingFiles.findIndex((f) => pathKey(f.dir, f.name) === openKey)
    : -1;

  const { playbackOf, toggle: togglePlay } = useSoundPreview({
    files: listingFiles,
    rootRef: listingRef,
    view,
    enabled: !draft,
  });

  const create = useCreateSubsetVersion();
  const requeueFile = useRequeueFilePreview();
  const { saved, flash } = useSavedFlash(2200);

  // ---- Handlers ---------------------------------------------------------

  const navigate = (next: string[]) => {
    setPath(next);
    setQuery("");
    setTypes(new Set());
    setOpenKey(undefined);
    setTreeOpen(false);
  };
  const toggleType = (ftype: FileType) => {
    setOpenKey(undefined);
    setTypes((prev) => {
      const next = new Set(prev);
      if (next.has(ftype)) next.delete(ftype);
      else next.add(ftype);
      return next;
    });
  };
  const clearResults = () => {
    setQuery("");
    setTypes(new Set());
  };
  const open = (file: { name: string; dir: string[] }) => setOpenKey(pathKey(file.dir, file.name));
  const play = (file: FlatFile) => {
    togglePlay(file);
    if (openKey) open(file);
  };
  const toggleSelect = (file: { name: string; dir: string[] }) =>
    setSelected((prev) => {
      const next = new Set(prev);
      const key = pathKey(file.dir, file.name);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const step = (delta: number) => {
    if (openIndex < 0 || listingFiles.length === 0) return;
    const next = Math.min(listingFiles.length - 1, Math.max(0, openIndex + delta));
    const file = listingFiles[next];
    setOpenKey(pathKey(file.dir, file.name));
  };

  const createSubset = () => {
    if (!asset?.current_version_id || historical) return;
    const fileIds = [...selected]
      .map((key) => byKey.get(key)?.id)
      .filter((id): id is number => id != null);
    if (fileIds.length === 0) return;
    create.mutate(
      { assetId, versionId: asset.current_version_id, file_ids: fileIds },
      {
        onSuccess: () => {
          setSelected(new Set());
          flash();
        },
      },
    );
  };

  const resetSelection = () => {
    setSelected(new Set());
    setOpenKey(undefined);
  };
  const startEdit = () => {
    if (!asset?.current_version_id) return;
    resetSelection();
    setEditError(undefined);
    setDraft({
      base: asset.current_version_id,
      files: asset.files,
      additions: [],
      removals: new Set(),
    });
  };
  const cancelEdit = () => {
    setDraft(null);
    setEditError(undefined);
    resetSelection();
  };
  const removeSelected = () => {
    if (!draft) return;
    const removals = new Set(draft.removals);
    for (const key of selected) {
      const id = byKey.get(key)?.id;
      if (id && id > 0) removals.add(id);
    }
    setDraft({ ...draft, removals });
    setSelected(new Set());
  };
  const save = () => {
    if (!asset || !draft || uploadId || conflict) return;
    setEditError(undefined);
    setUploadId(
      startPackUpload({
        name: asset.name,
        files: draft.additions,
        edit: { assetId, baseVersionId: draft.base, removeIds: [...draft.removals] },
        onSaved: () => {
          setVersionId(null);
          setUploadId(undefined);
          cancelEdit();
        },
        onClosed: (error) => {
          setUploadId(undefined);
          if (error) {
            setEditError(error.message);
            void reload();
          }
        },
      }),
    );
  };
  const download = async () => {
    if (!activeVersion) return;
    setDownloading(true);
    try {
      await downloadPack(assetId, activeVersion.id);
    } catch (err) {
      notify({
        tone: "error",
        title: "Could not download pack",
        message: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setDownloading(false);
    }
  };

  // ---- Keyboard: Esc steps up the hierarchy; arrows step open files -----

  const ctx = useRef({
    treeOpen,
    openKey,
    resultsMode,
    path,
    step,
    clearResults,
    onExit,
    onStepPackage,
  });
  useEffect(() => {
    ctx.current = {
      treeOpen,
      openKey,
      resultsMode,
      path,
      step,
      clearResults,
      onExit: draft ? undefined : onExit,
      onStepPackage: draft ? undefined : onStepPackage,
    };
  });
  const bindings = useMemo<KeyBinding[]>(
    () => [
      {
        key: "Escape",
        handler: () => {
          const c = ctx.current;
          if (c.treeOpen) setTreeOpen(false);
          else if (c.openKey) setOpenKey(undefined);
          else if (c.resultsMode) c.clearResults();
          else if (c.path.length > 0) setPath(c.path.slice(0, -1));
          else c.onExit?.();
        },
      },
      {
        key: "ArrowDown",
        handler: (e) => {
          if (ctx.current.openKey) {
            e.preventDefault();
            ctx.current.step(1);
          }
        },
      },
      {
        key: "ArrowUp",
        handler: (e) => {
          if (ctx.current.openKey) {
            e.preventDefault();
            ctx.current.step(-1);
          }
        },
      },
      {
        key: "ArrowRight",
        handler: (e) => {
          if (ctx.current.openKey) {
            e.preventDefault();
            ctx.current.step(1);
          } else if (ctx.current.onStepPackage) {
            e.preventDefault();
            ctx.current.onStepPackage(1);
          }
        },
      },
      {
        key: "ArrowLeft",
        handler: (e) => {
          if (ctx.current.openKey) {
            e.preventDefault();
            ctx.current.step(-1);
          } else if (ctx.current.onStepPackage) {
            e.preventDefault();
            ctx.current.onStepPackage(-1);
          }
        },
      },
    ],
    [],
  );
  useKeyboardShortcuts(bindings);

  if (!asset && loading) {
    return <LoadingState className="h-full" />;
  }
  if (!asset) {
    return (
      <div className="grid h-full place-items-center text-ui text-subtle-foreground">
        Asset not found.
      </div>
    );
  }

  return (
    <>
      <div className="@container/files relative flex h-full min-h-0">
        {/* A column from 768px of container width; below it, a drawer over the
          listing that the toolbar's tree button opens. The drawer covers that
          button, so the backdrop and Escape close it. */}
        {treeOpen && (
          <div
            aria-hidden
            onClick={() => setTreeOpen(false)}
            className="absolute inset-0 z-detail bg-black/40 @3xl/files:hidden"
          />
        )}
        <div
          className={cn(
            "w-[260px] shrink-0 border-r border-border bg-card",
            "@max-3xl/files:absolute @max-3xl/files:inset-y-0 @max-3xl/files:left-0 @max-3xl/files:z-detail @max-3xl/files:max-w-full @max-3xl/files:shadow-lg",
            !treeOpen && "@max-3xl/files:hidden",
          )}
        >
          <FileTreeSidebar
            assetName={asset.name}
            assetIcon={<Package size={13} className="text-subtle-foreground" />}
            query={query}
            onQueryChange={setQuery}
            tree={tree}
            totalFiles={allFiles.length}
            path={path}
            onNavigate={navigate}
            typeCounts={counts}
            activeTypes={types}
            onToggleType={toggleType}
          />
        </div>

        <div className="relative flex min-w-0 flex-1 flex-col">
          <FileBrowserToolbar
            leading={
              <IconButton
                aria-label="Folders and search"
                aria-expanded={treeOpen}
                size="sm"
                className="@3xl/files:hidden"
                onClick={() => setTreeOpen((v) => !v)}
              >
                <FolderTree />
              </IconButton>
            }
            assetName={asset.name}
            path={path}
            onNavigate={navigate}
            count={resultsMode ? listingFiles.length : folders.length + listingFiles.length}
            resultsMode={resultsMode}
            query={query}
            onClearResults={clearResults}
            view={view}
            onViewChange={setView}
            activeTypes={[...types]}
            onToggleType={toggleType}
          />

          {customPack && (
            <Toolbar className="flex-wrap gap-2">
              <Select
                disabled={!!draft}
                value={String(activeVersion?.id ?? "")}
                onValueChange={(value) => {
                  setVersionId(Number(value) === asset.current_version_id ? null : Number(value));
                  setPath(null);
                  resetSelection();
                }}
              >
                <SelectTrigger aria-label="Pack version" className="min-w-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {asset.versions.map((version, index) => (
                    <SelectItem key={version.id} value={String(version.id)}>
                      {version.version_label ||
                        version.store_version ||
                        `Version ${asset.versions.length - index}`}
                      {version.is_current ? " (current)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {!draft && activeVersion?.package_kind === "custom" && (
                <>
                  <Button
                    size="sm"
                    variant="secondary"
                    leadingIcon={<Download size={14} />}
                    disabled={downloading}
                    onClick={() => void download()}
                  >
                    Download pack
                  </Button>
                  {!historical && (
                    <Button size="sm" variant="secondary" onClick={startEdit}>
                      Edit files
                    </Button>
                  )}
                </>
              )}
            </Toolbar>
          )}
          {draft && (
            <div className="space-y-2 border-b border-border px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="secondary" disabled={!!uploadId} onClick={openAddFiles}>
                  Add files
                </Button>
                <span className="text-label text-muted-foreground">
                  Destination {targetFolder.join("/") || "Pack root"}
                </span>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={!selected.size || !!uploadId}
                  onClick={removeSelected}
                >
                  Remove selected
                </Button>
              </div>
              <p className="text-label text-muted-foreground" role="status">
                {draft.additions.length} to add · {draft.removals.size} to remove
              </p>
              {(editError || conflict) && (
                <p className="break-words text-ui text-destructive" role="alert">
                  {conflict
                    ? `File path conflicts with ${conflict}. Remove the existing file or discard the addition.`
                    : editError}
                </p>
              )}
              {draft.base !== asset.current_version_id && asset.current_version_id != null && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setDraft({
                      ...draft,
                      base: asset.current_version_id!,
                      files: asset.files,
                      removals: new Set(),
                    });
                    setEditError("Review the latest files and select any removals again.");
                    resetSelection();
                  }}
                  disabled={!!uploadId}
                >
                  Review latest version
                </Button>
              )}
              <div className="flex flex-wrap gap-2">
                {uploadId ? (
                  <Button size="sm" variant="ghost" onClick={() => cancelUpload(uploadId)}>
                    Cancel upload
                  </Button>
                ) : (
                  <Button size="sm" variant="ghost" onClick={cancelEdit}>
                    Cancel
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="primary"
                  disabled={
                    !!uploadId ||
                    !!conflict ||
                    draft.base !== asset.current_version_id ||
                    (!draft.additions.length && !draft.removals.size) ||
                    draft.files.length - draft.removals.size + draft.additions.length < 1
                  }
                  onClick={save}
                >
                  {uploadId ? "Saving…" : "Save as new version"}
                </Button>
              </div>
            </div>
          )}
          <div {...getRootProps({ className: "relative min-h-0 flex-1 overflow-auto p-3.5" })}>
            {draft && <input {...getInputProps()} />}
            {draft && <DropOverlay active={isDragActive} />}
            {historical && versionFiles.failed ? (
              <ErrorState title="Couldn't load version files" onRetry={versionFiles.reload} />
            ) : historical && versionFiles.loading ? (
              <LoadingState />
            ) : draft ? (
              <PackEditList
                folders={folders}
                files={[...listingFiles, ...replacements]}
                selected={selected}
                removals={draft.removals}
                disabled={!!uploadId}
                onOpenFolder={(name) => navigate([...path, name])}
                onSelect={toggleSelect}
                onUndo={(id) =>
                  setDraft({
                    ...draft,
                    removals: new Set([...draft.removals].filter((item) => item !== id)),
                  })
                }
                onDiscard={(id) =>
                  setDraft({
                    ...draft,
                    additions: draft.additions.filter((_, index) => -index - 1 !== id),
                  })
                }
              />
            ) : folders.length === 0 && listingFiles.length === 0 ? (
              <div className="grid h-full place-items-center text-center">
                <div>
                  <div className="text-ui text-muted-foreground">
                    {resultsMode
                      ? "No files match"
                      : path.length === 0
                        ? "No files in this pack"
                        : "This folder is empty"}
                  </div>
                  <div className="mt-1 text-label text-faint-foreground">
                    {resultsMode
                      ? "Try a different search or clear the file-type filter."
                      : path.length === 0
                        ? "This asset has no files to show."
                        : "Navigate up to find files."}
                  </div>
                </div>
              </div>
            ) : view === "grid" ? (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3">
                {folders.map((folder) => (
                  <FolderCard
                    key={`f/${folder.name}`}
                    name={folder.name}
                    count={countFiles(folder)}
                    onOpen={() => navigate([...path, folder.name])}
                  />
                ))}
                {listingFiles.map((file) => {
                  const key = pathKey(file.dir, file.name);
                  return (
                    <BrowserFileCard
                      key={key}
                      file={file}
                      selected={selected.has(key)}
                      open={openKey === key}
                      pathLabel={resultsMode ? file.dir.join("/") : undefined}
                      playback={playbackOf(file)}
                      onPlay={() => play(file)}
                      onOpen={() => open(file)}
                      onSelect={() => toggleSelect(file)}
                    />
                  );
                })}
              </div>
            ) : (
              <FileBrowserList
                folders={resultsMode ? [] : folders}
                files={listingFiles}
                showPath={resultsMode}
                selected={selected}
                onOpenFolder={(name) => navigate([...path, name])}
                onOpenFile={(file) => open(file)}
                onSelectFile={(file) => toggleSelect(file)}
                playbackOf={playbackOf}
                onPlayFile={play}
              />
            )}
            {truncated && (
              <div className="mt-3 text-center text-label text-faint-foreground">
                Showing the first {RESULTS_CAP} matches — refine your search to narrow the results.
              </div>
            )}
          </div>

          {!draft && !historical && (
            <FileSelectionBar
              count={selected.size}
              onClear={() => setSelected(new Set())}
              onCreateSubset={createSubset}
            />
          )}

          {saved && (
            <div className="absolute bottom-4 left-1/2 z-selbar flex -translate-x-1/2 items-center gap-2 rounded-full border border-border-strong bg-popover px-3.5 py-1.5 text-ui text-foreground shadow-lg">
              <Check size={13} className="text-success" /> Subset version created
            </div>
          )}
        </div>
      </div>
      {openFile && (
        <div className="absolute inset-y-0 right-0 z-detail w-full lg:w-[380px]">
          <FileDetailPanel
            assetName={asset.name}
            node={openFile}
            dir={openFile.dir}
            index={openIndex < 0 ? 0 : openIndex}
            total={listingFiles.length}
            onPrev={() => step(-1)}
            onNext={() => step(1)}
            onClose={() => setOpenKey(undefined)}
            onDownload={() => {
              if (openFile.objectKey) {
                void downloadFile(openFile.objectKey, openFile.name).catch(() => {});
              }
            }}
            previewStatus={openFile.previewStatus}
            previewError={openFile.previewError}
            onRequeuePreview={
              openFile.id != null && openFile.previewStatus !== "unsupported"
                ? () => requeueFile.mutate({ assetId, fileId: openFile.id! })
                : undefined
            }
            requeuePending={requeueFile.isPending}
            preview={<FilePreviewPane node={openFile} />}
          />
        </div>
      )}
    </>
  );
}

// BrowserFileCard resolves a file's thumbnail (backend derivative or native
// image) to an authenticated object URL and renders the grid tile. Kept as its
// own component so the per-file blob hook has a stable place to run; files with
// no previewable thumbnail fetch nothing and show their type placeholder.
function BrowserFileCard({
  file,
  selected,
  open: isOpen,
  pathLabel,
  playback,
  onPlay,
  onOpen,
  onSelect,
}: {
  file: FlatFile;
  selected: boolean;
  open: boolean;
  pathLabel?: string;
  playback?: FilePlayback;
  onPlay: () => void;
  onOpen: () => void;
  onSelect: () => void;
}) {
  const imageUrl = useFileThumbUrl(file);
  return (
    <FileCard
      data-file-key={pathKey(file.dir, file.name)}
      node={file}
      imageUrl={imageUrl}
      selected={selected}
      open={isOpen}
      pathLabel={pathLabel}
      playback={playback}
      onPlay={onPlay}
      onOpen={onOpen}
      onSelect={onSelect}
    />
  );
}
