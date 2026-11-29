# Counter reliability & storefront polish — design

Date: 2026-11-28 · Repo: erp-pos624/Corner.Pizza.1 · Base: `f0e5f4d`

## Intent

Corner Pizza runs its tills against the cloud API (`https://eatcornerpizza.com`, Vercel + Supabase).
The owner wants the counter to be fast and dependable during a rush: every configured station
printer fires at once using the client's own setup, an internet drop never stops cash sales or
loses an order, and placing an order no longer lags. Alongside that, a batch of storefront and
receipt polish the client asked for.

The cloud architecture stays. No local server.

## Goals

1. All matched printers print in parallel; each printer's saved role, template, category filter,
   channel filter and copies are honoured exactly as configured in the dashboard.
2. Desktop POS keeps working offline for cash orders: cached menu/settings/printers, local
   numbering, immediate printing, durable outbox, automatic in-order sync, conflicts flagged.
3. Order placement is noticeably faster (fewer DB round-trips, fewer refetches, non-blocking print).
4. Storefront: the listed copy/UX changes, a checkout upsell modal, toppings back on.
5. Receipts (both pipelines): short address, website instead of email, ☎ phone, short numeric
   order number, clear toppings.

## Non-goals

- No local/LAN server, no change to hosting.
- Offline support for card/wallet payments, delivery orders, dine-in tabs, refunds or cancels.
- Offline kitchen screen (KDS) — the station printers cover the kitchen until sync.
- Redesigning the printer settings screen or migrating existing printer rows.

## Anti-goals (failure even if it "works")

- Any existing printer row, template or category assignment rewritten, reset or ignored.
- An offline order dropped, duplicated on sync, or charged at a different price than printed.
- Duplicate or runaway sheets on the spooler.
- Customers able to discover the POS installer or staff sign-in from the storefront.

## Decisions made with the owner

| Topic | Decision |
|---|---|
| Short order number | One running counter that never resets (e.g. 57348, 57349…). Tills lease blocks ahead of time so offline numbers stay unique. |
| Toppings | Re-enable the toppings already in the database, current names/prices. |
| Topping scope | Every item, as today (drinks/desserts included). |
| POS download & staff sign-in | Hidden from customers. Download moves inside the dashboard, admin/owner only. `/download` is no longer public; the download-info API requires an admin session. |
| Conflict policy (from spec) | Never lose an order: server accepts an offline order at the price charged, allows stock to go negative, and flags it for review. |

## Approaches considered

**Offline outbox location**
- *A. Renderer (localStorage/IndexedDB).* Simple, but lost if the profile is reset, and the
  renderer has no access to tokens (they live in the main process by design).
- *B. Electron main process, JSON file in `userData` (chosen).* Same process that owns the session
  and makes every API call; survives renderer reloads/crashes; atomic write (temp file + rename).
- *C. Embedded SQLite.* Most robust, but a native module in the Squirrel build for a queue that
  rarely exceeds a few dozen rows. Not worth it.

**Offline numbering**
- *Leased blocks from one server counter (chosen).* Online orders take the next value; each
  terminal leases e.g. 25 numbers while online and spends them only when offline. Gaps and slight
  out-of-order numbers are accepted.
- *Terminal-prefixed numbers* (rejected: owner wants numeric only). *Random 5 digits* (rejected:
  collisions on busy days).

**Parallel printing**
- *Promise.all over every (job × printer) target, with a per-order dedupe guard (chosen).*
- *Main-process print queue service* (deferred: more moving parts than the problem needs).

## Design

### 1. Parallel, configuration-faithful printing (`packages/ui/src/lib/print-service.ts`, `hooks/useStationPrinting.ts`, `apps/desktop/src/main/printing.ts`)

- `printNewOrder` builds all jobs for the order (KITCHEN, CUSTOMER_RECEIPT, DELIVERY_DISPATCH as
  today, gated by the terminal's AUTO_PRINT capabilities) and dispatches every matched printer
  concurrently with `Promise.allSettled`. One slow/failed printer never delays or blocks another.
- Routing logic is unchanged and remains the only source of truth: `printersForJob` (role, active,
  channel rule, category match) and `blocksFor` (printer's own template + `categoryIds` for
  KITCHEN_BY_CATEGORY). No printer data is written. A test asserts that each printer receives
  blocks built from its own template and only its categories' lines.
- Installed Windows printer list is fetched once per dispatch round (not once per job) and cached
  for 30 s.
- Copies stay a single print call with `copies` (spooler) / looped writes (ESC/POS) as today.
- Duplicate guard: an in-memory map keyed `orderId|job|printerId` (TTL 2 min) skips a repeat
  dispatch of the same job (double-click, StrictMode double effect, retry). Manual "Reprint"
  bypasses it. ESC/POS jobs are never auto-retried after the socket connected.
- Main process: `printHtml` keeps its "printer must be installed" safety check but reads a 30 s
  cached printer list instead of asking Windows on every job.
- All printing stays fire-and-forget after the order succeeds; toasts report failures.

### 2. Offline mode + auto-sync (`apps/desktop/src/main/*`, `packages/ui`, `apps/server`)

**Read cache (main process).** `ApiClient` writes successful GET responses for a whitelist
(`/menu/catalog`, `/settings`, `/printers`, `/tables`, `/shifts/current`-equivalent used by POS) to
`userData/cache/<key>.json`, keyed by path + branch + language. When a whitelisted GET fails with a
network error/timeout, it returns the cached body with `stale: true`. UI shows a slim "Offline —
orders will sync" banner instead of the blocking overlay on the POS (the blocking overlay remains
for screens that cannot work offline, e.g. reports, and on the web dashboard).

**Offline order creation (renderer).** In `usePosCart`, if the create call fails with a network
error (or the connection hook already reports offline) and the order is eligible (TAKEAWAY, or
DINE_IN with a typed table number but no table picked from the floor plan and no tab — the floor
plan's table locking needs the server; CASH payment lines only; not pay-later/COD; channel POS or
TALABAT), the cart builds a
provisional `OrderDto` locally from the cached catalog using the same shared money/tax functions
the register already uses for its displayed totals (`computeOrderTax`). It takes the next number
from the terminal's leased block, hands the order to the main process outbox via a new bridge call
(`outbox.enqueue`), then shows the normal success dialog (marked "Offline — will sync") and prints
through the same parallel dispatcher. Ineligible orders show a clear "needs connection" message.

**Outbox (main process).** `userData/outbox.json`, append-only entries
`{ id, idempotencyKey, shortNumber, payload, provisionalTotals, createdAt, attempts, state, lastError, serverOrderId? }`,
written atomically. A sync loop runs on connectivity regained, on a 20 s timer while items are
pending, and on app start. It sends entries strictly in creation order, one at a time, to
`POST /orders` with `offline: { capturedAt, shortNumber, chargedTotal, terminalId }`.
- Network failure → stop, retry later (exponential backoff capped at 60 s).
- Success (incl. idempotent replay) → mark synced, keep 7 days for audit, then prune.
- 401 → wait for the user to sign in again; never discard.
- 4xx validation error → mark `NEEDS_REVIEW`, keep, continue with the next entry; visible in a
  POS "Offline orders" panel with retry. Nothing is ever deleted automatically.

**Server handling of offline orders (`orders.service.ts`).** When `offline` is present and the
caller is an authenticated terminal user:
- Stock: deduct with `allowNegative` semantics; shortages recorded instead of rejected.
- Price: recompute server-side as always; if the server total differs from `chargedTotal`, store
  the order at the **charged** amounts (what the customer paid and what was printed) and record the
  difference.
- Number: use the supplied `shortNumber` if it belongs to a block leased to that terminal and is
  unused; otherwise assign a fresh one and flag it.
- `createdAt` stays server time; `offlineCapturedAt` stores when it was rung up.
- Any of the above sets `syncConflicts` (JSON) and `needsReview = true`, audited as
  `order.offline_conflict`. Orders board gets a "Needs review" filter/badge.

**Auth while offline.** Access token expiry is ignored for offline creation (nothing is sent).
Sync uses the existing refresh flow; if the refresh token has expired, entries wait for sign-in.

### 3. Order placement performance

Server (`createOrder`):
- Run independent pre-transaction reads in parallel: branch, settings, menu context, table,
  customer, discount, delivery quote, open shift.
- Drop the two existence probes in `generateIdentifiers`; rely on the unique constraint with retry.
  The short number comes from the counter inside the transaction (one `UPDATE … RETURNING`).
- Replace the per-ingredient `updateMany` loop with one conditional `UPDATE … FROM (VALUES …)
  RETURNING` and compare returned rows to required rows (same atomic no-oversell guarantee; same
  error shape on shortage). Batch the stock-alert sync similarly.
- Keep one transaction, audit and idempotency behaviour unchanged. Existing concurrency tests must
  pass unchanged.

Client:
- After an order, invalidate only what the POS needs (`orders`, `tables` when dine-in, `shifts`,
  `kitchen`). Catalog is no longer refetched on every sale; it refreshes on its normal stale timer
  and on an insufficient-stock error.
- Printing is already non-blocking; with parallel dispatch it finishes sooner.

A before/after timing is captured with `apps/server/scripts/audit/load.mjs` against the local DB
(round-trip counts logged via Prisma query events) and reported in the handover.

### 4. Short numeric order number

- Migration (additive): table `order_counters (id text pk, value int)`, seeded with one row whose
  start value is 10000 (my call: first receipt reads 10001; avoids colliding visually with nothing
  and stays 5 digits for a long time); `orders.short_number int unique null`; table
  `order_number_leases (terminal_id, start, end, leased_at)`.
- Online create assigns `short_number` from the counter. `POST /orders/number-lease` returns the
  next 25 numbers for the calling terminal; the desktop keeps ≥10 unused, refilling when online.
- Existing orders keep `short_number = null`; displays fall back to the current `orderNumber`.
  `orderNumber`, invoice numbers and ids are unchanged everywhere internally; lookups unchanged.
- Receipts, kitchen tickets, invoice viewer, KDS cards and the POS success dialog show
  `#<shortNumber>`; the orders board shows it alongside the full number and is searchable by it.

### 5. Receipts (both pipelines)

- Settings gain optional `website` and `receiptAddress` (additive migration; existing row
  backfilled to `eatcornerpizza.com` and `EASTERN COURT, REHAB 2` only where null). Editable in
  Settings. Fallbacks: `receiptAddress → address`, `website → (none)`.
- Header lines: address, `☎ <phone>`, website. Email no longer printed. Per-printer
  `showStoreDetails` still controls whether any of this prints.
- Toppings print as `+ Extra: Mushrooms, Olives` (customer receipt adds each topping's price when
  the template shows prices; kitchen tickets print them bold, one per line when more than two).
- ESC/POS: `☎` is not ASCII; those printers print `Tel:` instead (they already drop non-ASCII).
- `InvoiceDocument.tsx` and `KitchenCopy.tsx`/`KitchenTicket.tsx` get the same content rules.
- Test-print sample uses a realistic short number and the new header.

### 6. Storefront

- `MealDetails.tsx`: remove the "What is in it" block and its message keys.
- Hero primary CTA always goes to `/meals`; the dashboard storefront editor no longer offers a
  different target for it (copy stays editable).
- Header lockup line reads `EASTCOURT • REHAB 2`.
- Footer: remove "Windows POS (.exe)" and "Staff sign-in". `/download` route removed from the
  storefront (falls through to not-found). `GET /api/public/desktop-download` moves to an admin-only
  staff route; a "Download POS app" card appears in the dashboard (Settings) for admins only.
  Note: if `DESKTOP_DOWNLOAD_URL` points at a public file host, anyone holding that exact URL can
  still fetch it; we only stop publishing it.
- Remove the "Prices include nothing hidden…" footer sentence (EN + AR).
- Cart drawer "Add more" closes the drawer and navigates to `/meals`.
- Upsell: clicking "Check out" in the cart drawer opens a "YOU MIGHT ALSO ENJOY" modal before
  navigating to `/checkout`. It shows up to 2 available items each from Desserts, Drinks and
  Appetizers (categories matched by slug/kind, items not already in the cart, sold-out excluded).
  Each card has a prominent "YES, ADD TO ORDER" button that adds the item (default size, no
  toppings) to the cart; a "No thanks, continue" link proceeds. Skipped entirely when no
  suggestions qualify. Shown once per checkout attempt.
- Toppings: an additive data step re-enables existing toppings (`isAvailable = true`), run as a
  documented one-off command; the official-menu sync no longer retires toppings (items/categories
  unchanged). No UI scoping change.

## Constraints

- Production DB is live Supabase: migrations additive only, applied with `prisma migrate deploy`.
- Desktop and web share `packages/ui`; web dashboard must keep working (no bridge → no offline,
  blocking overlay retained there).
- Money stays in minor units via shared helpers; no float arithmetic added.
- Existing tests, typecheck, lint, build must pass.

## Left to the builder

Exact component structure, copy wording in AR, banner styling (follow existing tokens),
block size tuning, test file layout.

## Release notes for handover

1. `prisma migrate deploy` on Supabase, then deploy web+API on Vercel.
2. Run the toppings re-enable command once.
3. Bump desktop version, run the desktop release workflow, set `DESKTOP_DOWNLOAD_URL`/`VERSION`/
   `SHA256` on Vercel. Download is now found in Dashboard → Settings (admins).
