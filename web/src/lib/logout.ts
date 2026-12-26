// Single logout entry point, shared by every "Sign out" control. Handles both
// auth modes and always lands the user back on /login — including from the
// authenticated-but-no-library state, where the only way out used to be a
// dead `<a href="#">`.

import { getCachedAuthMode } from "@/lib/authMode";
import { clearLocalSession } from "@/lib/localAuth";
import { getUserManager } from "@/lib/oidc";

const REVOKE_WAIT_MS = 2_000;

/**
 * Clears the session and opens the sign-in page. In OIDC mode it also revokes the refresh token,
 * waiting two seconds at most, and leaves the provider's own session alone.
 */
export async function logout(): Promise<void> {
  const mode = getCachedAuthMode();
  if (mode === "oidc") {
    await Promise.race([
      getUserManager()
        .signOut()
        .catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, REVOKE_WAIT_MS)),
    ]);
  } else {
    clearLocalSession();
  }
  // Full navigation (not React Router) so the query cache is wiped too.
  window.location.href = "/login";
}
