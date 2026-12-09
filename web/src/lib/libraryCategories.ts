import type { TagIndexCoverView, TagIndexEntryView } from "@/hooks/useDataQueries";

export interface LibraryCategory {
  id: string;
  label: string;
  shortcuts: string[];
  aliases?: string[];
}

export const LIBRARY_CATEGORIES: LibraryCategory[] = [
  { id: "2d", label: "2D", shortcuts: ["characters", "environments", "gui"] },
  { id: "3d", label: "3D", shortcuts: ["characters", "environments", "props"] },
  {
    id: "animations",
    label: "Animations",
    shortcuts: [],
    aliases: ["3d/animations", "2d/animations"],
  },
  { id: "audio", label: "Audio", shortcuts: ["music", "ambient", "sound-fx"] },
  { id: "tools", label: "Tools", shortcuts: ["utilities", "gui", "terrain"] },
  { id: "templates", label: "Templates", shortcuts: ["packs", "systems", "tutorials"] },
  {
    id: "textures",
    label: "Textures",
    shortcuts: [],
    aliases: ["2d/textures", "3d/textures", "2d/textures-materials", "3d/textures-materials"],
  },
  { id: "vfx", label: "VFX", shortcuts: ["particles", "shaders"] },
];

export function categoryId(path: string) {
  return path
    .split(/\s*[/>]\s*/)
    .map((part) =>
      part
        .trim()
        .replaceAll("&", " ")
        .replace(/[\s-]+/g, "-"),
    )
    .join("/");
}

export function categoryLabel(id: string) {
  if (id === "gui") return "GUI";
  if (id === "sound-fx") return "Sound FX";
  if (id === "textures-materials") return "Textures & Materials";
  const words = id.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function categoryUrl(category: LibraryCategory, child?: string, all = false) {
  const params = new URLSearchParams({ category: child ? `${category.id}/${child}` : category.id });
  if (all) params.set("view", "everything");
  return `/library?${params}`;
}

function inCategory(path: string, roots: string[]) {
  return roots.some((root) => path === root || path.startsWith(`${root}/`));
}

export function categoryEntries(
  entries: TagIndexEntryView[],
  category: LibraryCategory,
  child?: string,
) {
  const roots = child ? [`${category.id}/${child}`] : [category.id, ...(category.aliases ?? [])];
  return entries.filter((entry) => inCategory(categoryId(entry.path), roots));
}

export function categoryPaths(
  entries: TagIndexEntryView[],
  category: LibraryCategory,
  child?: string,
) {
  const roots = child ? [`${category.id}/${child}`] : [category.id, ...(category.aliases ?? [])];
  const paths = new Set(roots);
  for (const entry of categoryEntries(entries, category, child)) {
    if (!inCategory(entry.path, [...paths])) paths.add(entry.path);
  }
  return [...paths];
}

export function categoryChildren(entries: TagIndexEntryView[], category: LibraryCategory) {
  const children = categoryEntries(entries, category)
    .map((entry) => categoryId(entry.path).split("/"))
    .filter(([root]) => root === category.id)
    .map(([, child]) => child)
    .filter(Boolean);
  return [...new Set([...category.shortcuts, ...children])];
}

export function categoryCovers(entries: TagIndexEntryView[], limit: number): TagIndexCoverView[] {
  const covers = new Map<number, TagIndexCoverView>();
  for (let i = 0; i < limit; i++) {
    for (const entry of entries) {
      const cover = entry.covers[i];
      if (cover && !covers.has(cover.id)) covers.set(cover.id, cover);
      if (covers.size === limit) return [...covers.values()];
    }
  }
  return [...covers.values()];
}
