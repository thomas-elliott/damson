import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { logout } from "./logout";

const manager = vi.hoisted(() => ({
  revokeTokens: vi.fn<(types: string[]) => Promise<void>>(),
  removeUser: vi.fn<() => Promise<void>>(),
}));

vi.mock("@/lib/authMode", () => ({ getCachedAuthMode: () => "oidc" }));
vi.mock("@/lib/oidc", () => ({ getUserManager: () => manager }));

let signedIn: boolean;

beforeEach(() => {
  signedIn = true;
  manager.revokeTokens.mockReset();
  manager.removeUser.mockReset();
  manager.removeUser.mockImplementation(async () => {
    signedIn = false;
  });
  vi.stubGlobal("location", { href: "/library" });
});

afterEach(() => vi.unstubAllGlobals());

it("revokes the refresh token while the session still holds it", async () => {
  let revokedWhileSignedIn = false;
  manager.revokeTokens.mockImplementation(async (types) => {
    revokedWhileSignedIn = signedIn && types.includes("refresh_token");
  });

  await logout();

  expect(revokedWhileSignedIn).toBe(true);
  expect(signedIn).toBe(false);
});

it("still signs out when the provider cannot revoke", async () => {
  manager.revokeTokens.mockRejectedValue(new Error("no revocation endpoint"));

  await logout();

  expect(signedIn).toBe(false);
  expect(window.location.href).toBe("/login");
});
