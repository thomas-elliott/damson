// Single logout entry point, shared by every "Sign out" control. Handles both
// auth modes and always lands the user back on /login — including from the
// authenticated-but-no-library state, where the only way out used to be a
// dead `<a href="#">`.
//
// In OIDC mode it revokes the refresh token and clears the stored user. It
// never calls signoutRedirect(), which would end the SSO session for every app
// sharing the IdP. A provider that cannot revoke does not stop the sign-out.

import { getCachedAuthMode } from "@/lib/authMode";
import { clearLocalSession } from "@/lib/localAuth";
import { getUserManager } from "@/lib/oidc";

export async function logout(): Promise<void> {
  const mode = getCachedAuthMode();
  if (mode === "oidc") {
    const manager = getUserManager();
    await manager.revokeTokens(["refresh_token"]).catch(() => {});
    await manager.removeUser().catch(() => {});
  } else {
    clearLocalSession();
  }
  // Full navigation (not React Router) so the query cache is wiped too.
  window.location.href = "/login";
}
