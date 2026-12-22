import type { Meta, StoryObj } from "@storybook/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { MemoryRouter } from "react-router";

import type { TagIndexEntryView } from "@/hooks/useDataQueries";
import { categoryEntries, categoryPaths, LIBRARY_CATEGORIES } from "@/lib/libraryCategories";
import { queryKeys } from "@/lib/queryKeys";

import { LibraryBrowse } from "./LibraryBrowse";

const meta = {
  title: "App/LibraryBrowse",
  component: LibraryBrowse,
  parameters: { layout: "fullscreen" },
  decorators: [
    function WithCategoryCounts(Story, { args }) {
      const [client] = useState(() => {
        const queryClient = new QueryClient({
          defaultOptions: { queries: { staleTime: Infinity } },
        });
        for (const category of LIBRARY_CATEGORIES) {
          const total = categoryEntries(args.entries, category).reduce(
            (count, entry) => count + entry.count,
            0,
          );
          queryClient.setQueryData(
            queryKeys.assets({
              category_path: categoryPaths(args.entries, category),
              limit: 1,
              offset: 0,
            }),
            { assets: [], total },
          );
        }
        return queryClient;
      });
      return (
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <Story />
          </MemoryRouter>
        </QueryClientProvider>
      );
    },
  ],
} satisfies Meta<typeof LibraryBrowse>;

export default meta;

const ENTRIES: TagIndexEntryView[] = [
  {
    path: "3d/environments",
    count: 12,
    top_children: [],
    covers: [
      { id: 1, name: "Top-Down Graveyard", publisher: "Polyforge" },
      { id: 2, name: "Forest Village Kit", publisher: "Lowpoly Lab" },
    ],
  },
  {
    path: "3d/characters",
    count: 4,
    top_children: [],
    covers: [{ id: 3, name: "Monsters Ultimate Pack", publisher: "Meshtint" }],
  },
];

export const Categories: StoryObj<typeof meta> = { args: { entries: ENTRIES } };

/** Packs from the last day sit above the first category. */
export const WithRecentUploads: StoryObj<typeof meta> = {
  args: {
    entries: ENTRIES,
    recent: {
      assets: ["Fantasy Sounds Bundle", "Forest_Village_Kit", "Monsters Ultimate Pack"].map(
        (name, i) => ({
          id: i + 1,
          name,
          file_count: 12 * (i + 1),
          size_bytes: 48_000_000,
          needs_review: i === 0,
          created_at: "2026-04-20T11:00:00Z",
        }),
      ),
      total: 14,
      onOpen: () => {},
      packageHref: (id) => `/library/${id}/package`,
    },
  },
};
