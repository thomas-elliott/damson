# E2E flows

The Playwright suite (`web/e2e/`) drives the real SPA against a real Go backend and Postgres. It
exists for the bugs unit and component tests cannot reach: contract drift between the SPA and the
handlers, router and auth regressions on dependency bumps, and wiring across HTTP, DB, storage and
the job queue. A flow earns a spec when it is on the critical path, crosses those systems, and is
too slow to reproduce by hand on every change.

## How it runs

`just test e2e` builds `cmd/e2e-server` into `web/e2e/.bin`, then Playwright starts it and `vite dev`
through the `webServer` array in `web/playwright.config.ts` (`E2E_TARGET=preview` runs the built
bundle instead). Arguments go straight to Playwright, so `just test e2e --ui` gets the interactive
runner. The backend opens the database the `PG*` variables name; `just test e2e` creates one for the run
and drops it afterwards. One worker, no parallelism: every test shares the one backend and its database.

`cmd/e2e-server` mounts the production `api.Handler` and River queue in local-auth mode, against
the real SQL migrations. It does not mount `cmd/server`'s middleware (request id, request logging,
security headers, JSON body cap), the metadata service or store lookups, and its login throttle is
effectively off. It adds two test-only routes: `POST /api/test/reset` and `POST /api/test/users`
(seed a user, optionally sysadmin or with a library membership).

Specs import `test` from `web/e2e/fixtures.ts`, which resets the backend before every test. They
seed through the real API (`bootstrapAdmin`,
`uploadImport`, `createReferenceAsset`, `tagAsset`, `createTestUser`) and authenticate by writing the session
into local storage before the SPA loads (`installSession`); only the login, bootstrap and team-invite specs drive the forms.
`uploadImport` blocks until the import row is `done`. The OIDC spec runs entirely in the browser:
it intercepts `/api/auth/mode` and the IdP endpoints with `page.route`.

## Contract

Covered, one spec per flow in `web/e2e/tests/`: first-run bootstrap and the AuthGuard redirects,
local login, a deep link surviving local and OIDC sign-in, the library page rendering a seeded
asset, paging through the library with the page in the URL (reload, back/forward, page size,
clamping, reset on search), ticking two tags in the Tags picker to filter the library to either (a
sibling tag left out, the chips, a reload, removing one chip, Clear all) and the picker at a 400px
viewport, direct category shortcuts and breadcrumb navigation in Library Browse, triage (a needs-review reference with no
import listed, marked reviewed into Recently reviewed, and every row
action whole on screen at 400px), an upload from the Library Add dialog via the file picker or drop area, accepted and shown
as a placeholder, an invited member signing in straight into the team's library, the package page
(opened from the quick look onto a pack's files inside its lone root folder, Back to the results,
next and previous across a library page boundary by button and arrow
key, editing the current version from its own row and the delete-version confirm, a reference asset's
page, and the Files and Details switch at 400px), tag and licence edits surviving a
reload (a licence edit, made on the package page, also clearing its review), the OIDC callback and
sign-out, project pins (finding an asset past the first page or by its exact name behind newer
matches, choosing a version, changing a pinned version and its audit row, the unpin confirm, the
asset link), collection add/remove and paging, search, sysadmin gating of the audit page, paging
both audit pages (reload, back/forward, reset on search and scope, a search reaching a later page),
and library settings surviving a reload. The custom pack flow covers mixed drops, tag
selection, cancelling or uploading separately, editing, opening a project-pinned version and
downloading ZIPs of both saved versions. A double-click opens the package page from Recently
uploaded and from the grid. A mixed-size pack test checks the shared transfer limit
and resumes a 256 MiB file from the uploads dialog after a failed chunk and navigation to Projects.

Not covered:

- No spec fails an import, so Retry and Dismiss on a failed row are covered by
  `internal/handlers/api/triage_test.go` and `web/src/pages/TriagePage.test.tsx` only.
- No spec watches an import reach `done` through the UI. The upload spec stops at the 202 and the
  placeholder; `uploadImport` reaches `done` only as API seeding.
- Accessibility is checked only by the story suite (`just test stories`, axe at
  `a11y.test = "error"`), which `just check` and CI run but `just test` does not.
- Visual regression has no owner.
- Ordinary chunked uploads, below.

### Ordinary chunked uploads

The custom pack flow exercises the resumable transport in Playwright. The standalone archive
and CLI paths share that transport and have their own unit and integration checks.

What covers it instead:

- `web/src/lib/chunkedUpload.test.ts` — the browser half against a recorded fetch: chunk boundaries
  and ordering, the dedupe short-circuit, resume from stored state, retry on a transient failure,
  no retry on a rejected chunk, sign-in renewal, a lost reply, abort.
- `internal/handlers/api/uploads_test.go` — the server half against real Postgres and storage, with
  the chunk size injected small so a few bytes exercise the multi-chunk path.
- `internal/handlers/api/packs_test.go` — verified pack files stay staged until finalisation, retries
  resume at the first missing chunk, and cancelling or expiring a session releases staged bytes.
- `internal/storage/multipart_test.go` — one contract run against both storage backends.
- `cmd/dmsn/chunked_test.go` — the CLI half against a fake session server.

## Traps

- **Add a new table to `dataTables` in `cmd/e2e-server/main.go`.** Reset truncates that list
  (`CASCADE` reaches tables with a foreign key into it) rather than re-migrating, so a table outside
  both keeps its rows from one test into the next.
- **Don't assume reset clears stored objects.** It clears the database only; blobs persist in
  `E2E_DATA_DIR` (default `web/e2e/.e2e-data`) across tests and runs, so a re-uploaded fixture can
  dedupe onto an object an earlier test wrote.
- **Kill a leftover e2e-server before `just test e2e`.** Outside CI, Playwright reuses whatever
  already answers on `:8081` and `:5174`, so a stale server runs the old code. `just dev` uses
  other ports and can stay up.
- **Don't write a spec that needs store lookups or metadata enrichment.** The e2e server does not
  wire them, so those endpoints answer 503.
- **List `noConsoleErrors` in the test's arguments.** It is opt-in, not automatic; a happy-path spec
  without it lets console errors, the first sign of most upgrade regressions, pass.
- **Wait on a response or a locator, never `waitForTimeout`.** Use `page.waitForResponse` or the
  auto-waiting `expect`; a sleep turns a race into a flake.
- **Select by role, not `data-testid`.** Roles double as an accessibility check.
