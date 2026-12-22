import { useState, type ReactNode } from "react";
import { Boxes, ChevronLeft, Folder, FolderOpen, Folders } from "lucide-react";

import { cn } from "@/design-system/utils";
import { SearchInput } from "@/design-system/primitives/SearchInput";
import { FilterRow, FilterSidebar } from "@/design-system/compositions/FilterSidebar";
import { Section } from "@/design-system/compositions/Section";

import { FileGlyph } from "./FileGlyph";
import { fileTypeMeta, type FileType } from "./fileTypes";
import { countFiles, folderKeysToDepth, type FolderNode, type TreeNode } from "./fileTree";

// Folders shallower than this open on first render, so folders at this depth
// are visible but shut.
const DEFAULT_EXPANDED_DEPTH = 3;

export interface FileTreeSidebarProps {
  /** Scope header — the asset being browsed. */
  assetName: string;
  assetIcon?: ReactNode;
  onExit?: () => void;

  query: string;
  onQueryChange: (next: string) => void;

  tree: TreeNode[];
  /** Total files in the pack — shown against the "All files" root row. */
  totalFiles: number;
  /** Current folder path; navigating reveals it. Empty = root. */
  path: string[];
  onNavigate: (path: string[]) => void;

  /** File counts per type, for the filter group. */
  typeCounts: Partial<Record<FileType, number>>;
  activeTypes: Set<FileType>;
  onToggleType: (ftype: FileType) => void;

  className?: string;
}

/** Every folder key along a path, "/"-joined — the path itself included. */
function ancestorKeys(path: string[]): string[] {
  const keys: string[] = [];
  const acc: string[] = [];
  for (const seg of path) {
    acc.push(seg);
    keys.push(acc.join("/"));
  }
  return keys;
}

/**
 * Search, folder tree and file-type filter for one pack. The tree scrolls by
 * itself between the search box and the file types, which stay in view. A
 * folder's icon opens and shuts it, and is a stack of folders while it hides
 * subfolders. Its name navigates there, and pressing the current folder's name
 * again opens or shuts it too.
 */
export function FileTreeSidebar({
  assetName,
  assetIcon,
  onExit,
  query,
  onQueryChange,
  tree,
  totalFiles,
  path,
  onNavigate,
  typeCounts,
  activeTypes,
  onToggleType,
  className,
}: FileTreeSidebarProps) {
  // Seeded once: recomputing when the tree refetches would re-open folders the
  // user has since collapsed.
  const [openFolders, setOpenFolders] = useState<Set<string>>(
    () => new Set([...folderKeysToDepth(tree, DEFAULT_EXPANDED_DEPTH), ...ancestorKeys(path)]),
  );

  // Navigating reveals the new path by writing its ancestors into state, so a
  // manual collapse survives. Unioning them at render time instead would make
  // any folder on the current path impossible to collapse.
  const pathKey = path.join("/");
  const [prevPathKey, setPrevPathKey] = useState(pathKey);
  if (prevPathKey !== pathKey) {
    setPrevPathKey(pathKey);
    setOpenFolders((prev) => {
      const next = new Set(prev);
      for (const key of ancestorKeys(path)) next.add(key);
      return next;
    });
  }

  const toggleFolder = (key: string) =>
    setOpenFolders((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const types = (Object.keys(typeCounts) as FileType[]).sort(
    (a, b) => (typeCounts[b] ?? 0) - (typeCounts[a] ?? 0),
  );
  const folders = tree.filter((n): n is FolderNode => n.type === "folder");

  return (
    <FilterSidebar
      className={className}
      header={
        <div className="flex flex-col gap-2">
          {onExit && (
            <button
              type="button"
              onClick={onExit}
              title="Back to library"
              className="flex items-center gap-1.5 rounded-sm text-ui font-medium text-muted-foreground transition-colors duration-fast ease-standard hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronLeft size={13} className="shrink-0 text-subtle-foreground" />
              {assetIcon}
              <span className="truncate">{assetName}</span>
            </button>
          )}
          <SearchInput
            placeholder="Search files in this pack…"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
          />
        </div>
      }
      footer={
        <Section title="File type" className="border-b-0">
          <div className="-mx-2">
            {types.map((ftype) => (
              <FilterRow
                key={ftype}
                icon={<FileGlyph ftype={ftype} size={13} strokeWidth={1.6} />}
                label={fileTypeMeta(ftype).label}
                count={typeCounts[ftype]}
                active={activeTypes.has(ftype)}
                onClick={() => onToggleType(ftype)}
              />
            ))}
          </div>
        </Section>
      }
    >
      <nav aria-label="Folders" className="px-1">
        <TreeRow
          icon={<Boxes size={14} strokeWidth={1.5} />}
          label="All files"
          count={totalFiles}
          depth={0}
          active={path.length === 0}
          onActivate={() => onNavigate([])}
        />
        {folders.map((node) => (
          <TreeNavNode
            key={node.name}
            node={node}
            parent={[]}
            depth={0}
            openFolders={openFolders}
            toggleFolder={toggleFolder}
            activePathKey={pathKey}
            onNavigate={onNavigate}
            filtering={query.trim() !== "" || activeTypes.size > 0}
          />
        ))}
      </nav>
    </FilterSidebar>
  );
}

interface TreeNavNodeProps {
  node: FolderNode;
  parent: string[];
  depth: number;
  openFolders: Set<string>;
  toggleFolder: (key: string) => void;
  activePathKey: string;
  onNavigate: (path: string[]) => void;
  /** Results replace the folder listing, so the current folder navigates back to it. */
  filtering: boolean;
}

function TreeNavNode({
  node,
  parent,
  depth,
  openFolders,
  toggleFolder,
  activePathKey,
  onNavigate,
  filtering,
}: TreeNavNodeProps) {
  const here = [...parent, node.name];
  const key = here.join("/");
  const childFolders = node.children.filter((n): n is FolderNode => n.type === "folder");
  const expandable = childFolders.length > 0;
  const isOpen = expandable && openFolders.has(key);
  const active = activePathKey === key;
  const toggle = () => toggleFolder(key);
  const Icon = !expandable ? Folder : isOpen ? FolderOpen : Folders;
  return (
    <>
      <TreeRow
        icon={<Icon size={14} strokeWidth={1.5} />}
        label={node.name}
        count={countFiles(node)}
        depth={depth}
        active={active}
        onActivate={active && expandable && !filtering ? toggle : () => onNavigate(here)}
        expanded={isOpen}
        onToggle={expandable ? toggle : undefined}
      />
      {isOpen &&
        childFolders.map((child) => (
          <TreeNavNode
            key={child.name}
            node={child}
            parent={here}
            depth={depth + 1}
            openFolders={openFolders}
            toggleFolder={toggleFolder}
            activePathKey={activePathKey}
            onNavigate={onNavigate}
            filtering={filtering}
          />
        ))}
    </>
  );
}

interface TreeRowProps {
  icon: ReactNode;
  label: string;
  count?: number;
  depth: number;
  active?: boolean;
  onActivate?: () => void;
  expanded?: boolean;
  /** Makes the icon a button that opens and shuts the folder. */
  onToggle?: () => void;
}

/**
 * One tree row. The icon toggle and the navigate target are sibling buttons
 * inside a non-interactive container, never nested, so the row stays free of
 * the axe "nested-interactive" violation.
 */
function TreeRow({
  icon,
  label,
  count,
  depth,
  active,
  onActivate,
  expanded,
  onToggle,
}: TreeRowProps) {
  return (
    <div
      style={{ paddingLeft: 4 + depth * 12 }}
      className={cn(
        "flex items-center gap-1 rounded-sm pr-2 text-ui transition-colors duration-fast ease-standard",
        active ? "bg-primary-soft text-foreground" : "text-muted-foreground hover:bg-muted",
      )}
    >
      {onToggle && (
        <button
          type="button"
          aria-label={expanded ? "Collapse folder" : "Expand folder"}
          aria-expanded={expanded}
          onClick={onToggle}
          className="grid size-6 shrink-0 place-items-center rounded-xs text-subtle-foreground transition-colors duration-fast ease-standard hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {icon}
        </button>
      )}
      <button
        type="button"
        aria-current={active ? "true" : undefined}
        title={label}
        onClick={onActivate}
        className="flex min-w-0 flex-1 items-center gap-1 py-1 text-left text-muted-foreground transition-colors duration-fast ease-standard hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring aria-[current=true]:text-foreground"
      >
        {!onToggle && (
          <span className="grid w-6 shrink-0 place-items-center text-subtle-foreground">
            {icon}
          </span>
        )}
        <span className="flex-1 truncate">{label}</span>
        {count !== undefined && (
          <span className="text-mono tabular-nums text-subtle-foreground">{count}</span>
        )}
      </button>
    </div>
  );
}
