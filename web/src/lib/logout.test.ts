import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { logout } from "./logout";

const manager = vi.hoisted(() => ({ signOut: vi.fn<() => Promise<void>>() }));

vi.mock("@/lib/authMode", () => ({ getCachedAuthMode: () => "oidc" }));
vi.mock("@/lib/oidc", () => ({ getUserManager: () => manager }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("location", { href: "/library" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("leaves for the sign-in page when the provider cannot revoke", async () => {
  manager.signOut.mockRejectedValue(new Error("no revocation endpoint"));

  await logout();

  expect(window.location.href).toBe("/login");
});

it("waits two seconds at most for a provider that does not answer", async () => {
  manager.signOut.mockReturnValue(new Promise(() => {}));

  void logout();
  await vi.advanceTimersByTimeAsync(2_000);

  expect(window.location.href).toBe("/login");
});
