import { afterEach, beforeEach, expect, it, vi } from "vitest";

const AUTHORITY = "https://idp.test";
const USER_KEY = `oidc.user:${AUTHORITY}:damson`;

function jwt(id: string): string {
  const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "");
  return `${part({ alg: "none" })}.${part({ sub: "u1", jti: id })}.x`;
}

function storeUser() {
  window.localStorage.setItem(
    USER_KEY,
    JSON.stringify({
      id_token: jwt("old"),
      access_token: "old",
      refresh_token: "refresh-0",
      token_type: "Bearer",
      profile: { sub: "u1" },
      expires_at: Math.floor(Date.now() / 1000) + 30,
    }),
  );
}

async function openTab() {
  vi.resetModules();
  const { configureOidc } = await import("./oidc");
  return configureOidc({ authority: AUTHORITY, client_id: "damson" });
}

let redeemed: string[];
let revoke: () => Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  redeemed = [];
  revoke = async () => json({});
  storeUser();
  let queue = Promise.resolve<unknown>(undefined);
  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, work: () => Promise<unknown>) => {
        const turn = queue.then(work);
        queue = turn.catch(() => {});
        return turn;
      },
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/openid-configuration")) {
        return json({
          issuer: AUTHORITY,
          token_endpoint: `${AUTHORITY}/token`,
          revocation_endpoint: `${AUTHORITY}/revoke`,
        });
      }
      if (url.endsWith("/revoke")) return revoke();
      const token = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
      if (redeemed.includes(token)) return json({ error: "invalid_grant" }, 400);
      redeemed.push(token);
      return json({
        id_token: jwt(`new-${redeemed.length}`),
        access_token: "new",
        refresh_token: `refresh-${redeemed.length}`,
        token_type: "Bearer",
        expires_in: 3600,
      });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

it("redeems a refresh token once when two tabs renew together", async () => {
  const [one, two] = [await openTab(), await openTab()];

  const [a, b] = await Promise.all([one.signinSilent(), two.signinSilent()]);

  expect(redeemed).toEqual(["refresh-0"]);
  expect(b?.id_token).toBe(a?.id_token);
});

it("clears the session before waiting for the provider to revoke it", async () => {
  const tab = await openTab();
  let revoking!: () => void;
  const reached = new Promise<void>((resolve) => (revoking = resolve));
  revoke = () => {
    revoking();
    return new Promise(() => {});
  };

  void tab.signOut();
  await reached;

  expect(window.localStorage.getItem(USER_KEY)).toBeNull();
});
