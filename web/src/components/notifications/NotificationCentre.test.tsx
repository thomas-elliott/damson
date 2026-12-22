import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import { NotificationProvider, useNotifications } from "./NotificationProvider";

function Harness() {
  const { setOpen } = useNotifications();
  return <button onClick={() => setOpen(true)}>open-centre</button>;
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <NotificationProvider>
        <Harness />
      </NotificationProvider>
    </QueryClientProvider>,
  );
}

const STORAGE_KEY = "damson.notifications";

describe("NotificationCentre", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("is hidden until opened", async () => {
    mount();
    expect(screen.queryByRole("region", { name: "Notification centre" })).toBeNull();
    await userEvent.click(screen.getByText("open-centre"));
    expect(screen.getByRole("region", { name: "Notification centre" })).toBeInTheDocument();
  });

  it("marking a notification read removes it from the Unread tab", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        {
          id: "n1",
          tone: "info",
          title: "Hello there",
          createdAt: Date.now(),
          read: false,
          source: "toast",
        },
      ]),
    );
    mount();
    await userEvent.click(screen.getByText("open-centre"));

    expect(screen.getByText("Hello there")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Mark read" }));

    await waitFor(() => expect(screen.queryByText("Hello there")).toBeNull());
    expect(screen.getByText("No new notifications")).toBeInTheDocument();
  });

  // The panel's heading already says Notifications; the tabs split it.
  it("names its tabs Unread and Read, and announces an empty tab", async () => {
    mount();
    await userEvent.click(screen.getByText("open-centre"));
    expect(screen.getByRole("tab", { name: "Unread" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Read" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /Notifications/ })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("No new notifications");
  });
});
