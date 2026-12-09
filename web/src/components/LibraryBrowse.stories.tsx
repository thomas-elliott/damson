import type { Meta, StoryObj } from "@storybook/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { MemoryRouter } from "react-router";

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

export const Categories: StoryObj<typeof meta> = {
  args: {
    entries: [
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
    ],
  },
};
