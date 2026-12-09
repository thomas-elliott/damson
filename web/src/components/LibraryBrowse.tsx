import { Link, useNavigate } from "react-router";

import { useBlobUrls } from "@/components/filebrowser/useFileObjectUrl";
import { Button, PageContent, TagIndexCard, tidyAssetName } from "@/design-system";
import { useAssets, type TagIndexEntryView } from "@/hooks/useDataQueries";
import {
  categoryChildren,
  categoryCovers,
  categoryEntries,
  categoryLabel,
  categoryPaths,
  categoryUrl,
  LIBRARY_CATEGORIES,
  type LibraryCategory,
} from "@/lib/libraryCategories";

export function LibraryBrowse({
  entries,
  category,
}: {
  entries: TagIndexEntryView[];
  category?: LibraryCategory;
}) {
  return (
    <PageContent className="gap-4">
      {category ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-subhead-bold">Subcategories</h2>
            <Button asChild variant="secondary" size="sm">
              <Link to={categoryUrl(category, undefined, true)}>
                View all {category.label} assets
              </Link>
            </Button>
          </div>
          <SubcategoryGrid
            category={category}
            entries={entries}
            subcategories={categoryChildren(entries, category)}
          />
        </>
      ) : (
        <div className="flex flex-col gap-6">
          {LIBRARY_CATEGORIES.map((item) => (
            <CategorySection key={item.id} category={item} entries={entries} />
          ))}
        </div>
      )}
    </PageContent>
  );
}

const mosaicGrid = "grid grid-cols-1 gap-4 sm:grid-cols-2 md:grid-cols-4";

interface CategoryProps {
  category: LibraryCategory;
  entries: TagIndexEntryView[];
}

function CategorySection({ category, entries }: CategoryProps) {
  const { total, loading, failed, placeholder } = useAssets(
    { category_path: categoryPaths(entries, category) },
    true,
    { limit: 1, offset: 0 },
  );
  const children = categoryChildren(entries, category);
  const populatedChildren = children.filter((child) =>
    categoryEntries(entries, category, child).some((entry) => entry.count > 0),
  );
  const showCategoryMosaic =
    populatedChildren.length === 0 &&
    categoryEntries(entries, category).some((entry) => entry.count > 0);
  return (
    <section aria-label={category.label} className="flex flex-col gap-3">
      <div className="flex items-baseline gap-2">
        <h2 className="font-display text-title-bold">
          <Link
            to={categoryUrl(category)}
            className="rounded-sm hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            {category.label}
          </Link>
        </h2>
        {!loading && !failed && !placeholder && (
          <span className="text-mono text-subtle-foreground">
            {total} {total === 1 ? "asset" : "assets"}
          </span>
        )}
      </div>
      {showCategoryMosaic ? (
        <div className={mosaicGrid}>
          <CategoryMosaic category={category} entries={entries} />
        </div>
      ) : (
        <SubcategoryGrid category={category} entries={entries} subcategories={populatedChildren} />
      )}
    </section>
  );
}

function SubcategoryGrid({
  category,
  entries,
  subcategories,
}: CategoryProps & { subcategories: string[] }) {
  if (subcategories.length === 0) return null;

  return (
    <ul className={mosaicGrid}>
      {subcategories.map((child) => (
        <li key={child}>
          <CategoryMosaic category={category} child={child} entries={entries} />
        </li>
      ))}
    </ul>
  );
}

function CategoryMosaic({ category, child, entries }: CategoryProps & { child?: string }) {
  const navigate = useNavigate();
  const matching = categoryEntries(entries, category, child);
  const previews = categoryCovers(matching, 3).map((cover) => ({
    name: tidyAssetName(cover.name),
    publisher: cover.publisher,
    url: cover.thumbnail_object_key ? `/api/thumbs/${cover.thumbnail_object_key}` : undefined,
  }));
  const images = useBlobUrls(previews.flatMap(({ url }) => (url ? [{ url }] : [])));
  const covers = previews.map(({ name, publisher, url }) => ({
    name,
    publisher,
    imageUrl: url ? images[url] : undefined,
  }));
  return (
    <TagIndexCard
      path={child ? `${category.id}/${child}` : category.id}
      label={child ? categoryLabel(child) : `View all ${category.label} assets`}
      count={child && matching.length === 1 ? matching[0].count : undefined}
      covers={covers}
      onOpen={() => navigate(categoryUrl(category, child, !child))}
    />
  );
}
