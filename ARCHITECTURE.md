# Architecture

BookMyVenue is a single Next.js application: React server components render the pages, server
actions and JSON route handlers perform every mutation, and Postgres stores the data (embedded PGlite locally). Redis sits in
front of the booking write path for slot locks and a short availability cache, but the app runs
without it.

This document explains the layers, the booking pipeline, the schema, and which parts are real
integrations versus demo data.

---

## 1. Stack

| Layer | Technology | Why |
| --- | --- | --- |
| UI | Next.js 15 App Router, React 19 server components | Server-rendered pages, no client state to sync for a booking flow |
| Mutations | Next.js server actions (`src/app/actions.ts`) + JSON APIs (`src/app/api/**`) | One rule layer shared by both entry points |
| Rules | `src/lib/rules.ts` | Pure-ish functions over a `Database` handle, directly unit tested |
| Database | Postgres via `pg` (`DATABASE_URL`); embedded PGlite (`@electric-sql/pglite`) locally | Managed Postgres on Neon/Vercel; schema created on start; partial unique index enforces slot exclusivity |
| Coordination | Redis via `ioredis` (`src/lib/slots.ts`) | Distributed slot locks and a 15-second availability cache; in-memory fallback |
| Payments | `src/lib/payments.ts`, `src/lib/checkout.ts`, `src/lib/payouts.ts` | 25% deposit opened on confirmation, paid at `/checkout/<reference>`, captured by the demo provider or a PSP webhook; owner payout ledger |
| Object storage | S3-compatible `PUT` signed with `aws4fetch` | Cover photos, no local writes |
| Auth | scrypt password hashes, HMAC-signed httpOnly cookie | No third-party identity provider needed |
| Geo | Stored coordinates, haversine, OpenStreetMap embed + Nominatim geocoding | Keyless maps with a real location model |
| Tests | Node test runner + `tsx`, in-memory Postgres (PGlite) fixture | No test framework dependency; CI runs tests and a production build |

---

## 2. Layers

```
browser
  │  HTML forms (server actions)            fetch JSON (API clients)
  ▼                                          ▼
src/app/actions.ts                    src/app/api/**/route.ts
  │  auth guard, form parsing,          │  session guard, JSON parsing,
  │  revalidate + redirect              │  idempotency claim, status codes
  └───────────────┬─────────────────────┘
                  ▼
        src/lib/rules.ts  (validation + booking decisions)
                  │
      ┌───────────┼──────────────────┐
      ▼           ▼                  ▼
 src/lib/slots  src/lib/payments  src/lib/queries
 (Redis locks)  (deposits,        (read model)
                 checkout, payouts)
      │           │                  │
      └───────────┴────────┬─────────┘
                           ▼
                 src/lib/db.ts (Postgres schema + seed)
```

`src/lib/rules.ts` never redirects or formats HTML, and route handlers never re-implement a rule.
That is what lets the same booking logic be called from a form and from `POST /api/bookings`.

---

## 3. Booking pipeline

A request for `morning + evening` on one date:

1. **Authenticate and validate.** Session cookie → `getCurrentUser()`; the role must be `renter`.
   `validateSlotBooking` checks the date is a real calendar day today or later, the venue is open on
   that weekday, slots are known and distinct (max three, with `full-day` expanding to all three),
   and guests are within `1..capacity`.
2. **Take slot locks.** `slotLocker().acquire(["lock:<venueId>:<date>:<slot>", …])` issues
   `SET key token PX 10000 NX` per slot. If any slot is held, every lock already taken is released
   and the request fails with a retry message. This serialises competing requests across processes.
3. **Write one transaction.** All rows are inserted with `INSERT … ON CONFLICT DO NOTHING` inside
   one Postgres transaction. A `changes === 0` on any row throws, the transaction rolls back, and no
   slot is held. The partial unique index `bookings_live_slot` is the final authority even if a lock
   is lost or Redis is down.
4. **Release and invalidate.** Locks are released in a `finally` block (compare-and-delete, so a
   stale owner cannot free someone else's lock) and the availability cache key is deleted.
5. **Owner answers the group.** Accept/decline applies to every pending row in the booking group.
   Accepting opens a 25% deposit per row in `authorised` state; nothing is charged until the guest
   pays at `/checkout/<reference>` (section 3b).
6. **Expire.** A pending request carries an `expires_at` deadline (48 hours by default).
   `expireStaleHolds` in `src/lib/expiry.ts` moves every past-due row of a request to `expired`,
   which the partial unique index ignores, so the slot is free again; any deposit collected
   against those rows is refunded. It runs before every booking attempt, on both dashboard reads,
   and from `npm run expire-holds` for a scheduler.
7. **Notify.** The same transaction that writes the holds inserts one `notifications` row for
   the venue's owner, keyed by the booking group. The owner studio reads it immediately with an
   unread count; `npm run notify` delivers it over `NOTIFY_WEBHOOK_URL`, Resend email, a
   WhatsApp template message, or to stdout, and marks it `sent`. See section 3a.
8. **Cancel.** Cancelling any row cancels the whole live group and refunds each collected deposit.

Rows are grouped by `bookings.group_id`; each row is one slot, priced per slot. That keeps the
existing unique index and per-slot payments intact while letting a request cover several slots.

### 3a. Notification outbox

`src/lib/notifications.ts` owns the queue. A row carries the recipient, event kind, a dedupe
key (the booking group), rendered subject/body, an `action_url`, delivery state, attempt count
and timestamps. `(user_id, kind, dedupe_key)` is unique, so queueing the same event twice is a
no-op — which is what lets the boot backfill and retried requests stay safe.

The write happens inside the booking transaction: either the request and its notification both
exist, or neither does. Delivery is separate and idempotent by state, not by timer:

- `pendingNotifications` selects rows in id order; each row is claimed by an `UPDATE … WHERE
  status = 'pending'` when it is marked `sent`, so two overlapping runs cannot deliver it twice.
- A transport error records `last_error`, increments `attempts` and leaves the row `pending` for
  the next run; after five attempts it is parked as `failed`.
- `outboxTransport` picks the channel in this order: `NOTIFY_WEBHOOK_URL` (JSON POST),
  `RESEND_API_KEY` + `NOTIFY_EMAIL_FROM` (Resend HTTP API, plain-text email),
  `WHATSAPP_TOKEN` + `WHATSAPP_PHONE_ID` (WhatsApp Cloud API template message to the number
  saved on `users.whatsapp_phone`), and otherwise prints to stdout, so the app needs no
  provider credentials to run.
- `backfillRequestNotifications` queues one row per pending group that has none, so an existing
  install and the demo seed fill the owner inbox without replaying a booking.

Read state (`read_at`) is separate from delivery state: the inbox is the owner's copy, while
`sent_at` records the outbound channel. `unreadNotificationCount` drives the studio badge.

### 3b. Deposit checkout and payouts

`src/lib/checkout.ts` turns an accepted request into something the guest can pay. It requires
the signed-in guest to own the group and the group to be `confirmed`, opens one `payments` row per
slot through `authoriseDeposit`, and returns one session: the first row's reference, the summed
deposit, the provider, and a checkout URL. Calling it again reuses those rows, so the reference is
stable. A multi-slot request is therefore one deposit amount even though each slot keeps its own
payment row.

- `demo` maps the checkout to `/checkout/<reference>`. The page's pay button calls `payDeposit`,
  which loops the group's authorised rows through `handleWebhookEvent` — the same function the
  signed webhook route calls — so demo settlement is captured, idempotent and audited exactly like
  a provider delivery.
- `razorpay` stays on the local page too. `ensureRazorpayOrder` creates one Razorpay order for
  the summed deposit (paise), stores its id as `payments.provider_order_id` on the group's first
  row and reuses it on every reopen. The page opens Razorpay's hosted checkout with the order id
  and public key id. `POST /api/payments/webhook` accepts Razorpay's `X-Razorpay-Signature`
  (HMAC-SHA256 of the raw body with `RAZORPAY_WEBHOOK_SECRET`): `payment.captured`/`order.paid`
  settle every row of the matched order's group after checking the amount (paise) and INR
  currency, and `refund.processed` refunds the group. `refund.created` and `refund.failed` are
  acknowledged but ignored, because a created refund can still fail. The payment id is stored in
  `payments.provider_payment_id` so refund events match the rows. Both handled events call the
  same `handleWebhookEvent` as the generic contract, so the audit and payout rules are shared.
- `stripe` also stays on the local page. `ensureStripeSession` creates one Stripe Checkout
  Session for the summed deposit in paise (INR), stores its id as `payments.provider_order_id`
  on the group's first row, and reuses an open session on every reopen (an expired session is
  replaced). The page links to `session.url`; the session and its PaymentIntent carry our
  reference and group id in their metadata. `POST /api/payments/webhook` accepts Stripe's
  `Stripe-Signature` (`t=<timestamp>,v1=<hex>`, HMAC-SHA256 of `<timestamp>.<raw body>` with
  `STRIPE_WEBHOOK_SECRET`, five-minute tolerance): a paid `checkout.session.completed` (or
  `checkout.session.async_payment_succeeded`) settles every row of the matched group after
  checking the amount (paise) and INR currency, and `charge.refunded` refunds the group (partial
  refunds are not modelled). The PaymentIntent id is stored in `payments.provider_payment_id` so
  refund events match the rows. `APP_URL` sets the return-link base, falling back to the request
  host.
- Any other provider uses `PAYMENT_CHECKOUT_URL` (`{reference}`, `{amount}`) and the deposit stays
  `authorised` until `POST /api/payments/webhook` verifies the HMAC and captures it.
- `payment_events` is append-only: every processed `payment.succeeded`/`payment.refunded` is
  recorded with its reference, type and duplicate flag, including retries.
- Capturing queues a `payouts` row for the venue (`payoutFor`, booking total minus the commission
  read from `settings` at that moment). Refunding cancels a pending row. An administrator settles a
  pending row by hand on `/admin` (`settlePayout`), which records the transfer reference and the
  `paid_by` admin; submitting the same payout twice is a no-op.
- `transferDuePayouts` in `src/lib/payouts.ts` is the payout sweep (`npm run payouts`).
  `PAYOUT_PROVIDER` picks the channel: `demo` settles due rows locally through
  `settleDuePayouts` with a `demo_payout_…` reference; `razorpayx` sends each due row through
  `src/lib/razorpayx.ts` (`POST /v1/payouts`, HTTP Basic auth, amount in paise, the owner's
  saved bank account as an IMPS bank account or UPI VPA, `reference_id` = `bmv-payout-<id>`).
  A 2xx response stores the transfer id (`pout_…`) in `payouts.reference` and marks the row
  `paid`; the owner studio and admin ledger both read that row. Any failure (non-2xx, network
  error or a missing saved account) keeps the row `pending` and records `payouts.last_error`,
  which the admin ledger shows. Only pending rows are selected, so a retry cannot pay twice.
  Other provider names report what is due and send nothing. Missing RazorpayX settings throw
  before any provider call.
- `POST /api/payouts/webhook` (in `src/app/api/payouts/webhook/route.ts`) receives RazorpayX
  payout status events. `X-Razorpay-Signature` is checked against the HMAC-SHA256 of the raw
  body with `RAZORPAYX_WEBHOOK_SECRET` (missing secret `503`, bad signature `401`).
  `parseRazorpayxPayoutWebhook` in `src/lib/razorpayx.ts` reads the event name, transfer id,
  `reference_id` and the reason from `status_details.description` or `failure_reason`.
  `applyPayoutWebhook` in `src/lib/payouts.ts` matches the payout by its stored transfer id,
  or by `bmv-payout-<id>` for a pending row with no reference (a lost sweep write).
  `payout.processed` keeps or marks the row `paid`. `payout.failed`, `payout.reversed` and
  `payout.rejected` reopen a paid row to `pending` with the reason in `last_error` and clear
  the reference, so the next sweep sends a new transfer. When the booking is cancelled,
  declined or expired, or its payment is refunded, the row becomes `cancelled` instead: the
  guest refund is respected and the owner is not paid again for a refunded booking. A row
  owned by a newer transfer (or settled manually) never matches a late event for an old
  transfer. Every handled delivery is appended to `payout_events` with its outcome.
- Owners save bank or UPI details in the owner studio; `validatePayoutAccount` checks the holder
  name, phone (10–15 digits, country code kept), account number (9–18 digits) and IFSC, or a UPI
  ID, and `savePayoutAccount` upserts one row per owner in `payout_accounts`.
- The commission is stored in `settings` as integer basis points (1000 = 10%), set from the admin
  page and capped at 50%. Because the rate is read at capture, changing it never rewrites a payout
  that was already queued; `src/lib/ledger.ts` reports the split from the stored payout row rather
  than recomputing it.

### 3c. Venue editing and calendar blocks

`updateVenue` and `validateVenueDetails` in `src/lib/rules.ts` own listing edits; create and edit
share the same validation. The owning owner is checked in the server action (`updateVenueAction`)
and again in the rule. An edit keeps the slug and the moderation status, replaces the cover photo
only when a new file is uploaded, and re-geocodes only when the address or city changed.

Owners list the features inside the venue (`venues.highlights`, a JSON text list edited as one
line per feature on the create and edit pages, e.g. "Chairs and tables for 100", "Fast Wi-Fi",
"Power backup"). `validateHighlights` trims each line, collapses spaces, drops blanks and
case-insensitive duplicates, requires 2 to 80 characters per item and caps the list at 12 items.
Venue reads return `highlights` as a string array (empty when none are saved), and the venue page
shows them in an **Inside the venue** card grid; the owning owner sees a link to the edit form
when the list is empty.

A calendar block is one whole date in `venue_blocks`, keyed `UNIQUE(venue_id, date)` and kept
apart from `bookings`, so the live-slot partial unique index is untouched. `blockVenueDate` and
`unblockVenueDate` reject anyone who does not own the venue, refuse invalid or past dates (on
block) and take an optional reason; blocking the same date twice updates the reason. `isDateBlocked`
is checked in `createBookingGroup` and `createBookingRequest`, and `POST /api/bookings` returns `422`
before the group is created. The venue page renders every slot of a blocked day as **Blocked**, and
`GET /api/venues/[slug]/availability` sets `available: false` and `blocked: true`. Blocking or
removing a block forgets the availability cache key for that date.

### 3d. Recurring availability and full-day holds

`venues.open_weekdays` stores the weekdays a venue takes bookings as comma-separated JavaScript
weekday numbers (`0` = Sunday), all seven by default so demo data and existing listings show a
full week. Owners set them on the venue edit page; `validateOpenWeekdays` rejects an empty or
invalid list. `parseOpenWeekdays`, `formatOpenWeekdays` and `isVenueOpenOn` in `src/lib/rules.ts`
handle the stored form, and `isVenueClosedOn` reads the row for a date. `validateBookingRequest`,
`validateSlotBooking`, `createBookingRequest` and `createBookingGroup` reject a closed weekday
with `CLOSED_DAY_MESSAGE`; `POST /api/bookings` returns `422`. The venue page filters its
upcoming grid to open days and names closed weekdays, and `GET /api/venues/[slug]/availability`
returns `closed: true` with every slot `available: false`. `venue_blocks` (section 3c) remains the
one-off closed date.

A full-day hold is the pseudo-slot `full-day`. `normaliseSlots` expands it to all three slot ids,
so a full-day request is one booking group with one row per slot, priced as three slots. The
existing partial unique index (`bookings_live_slot`) then makes a full-day request clash with any
single-slot hold that day, and the all-or-nothing transaction rolls the whole group back.

### 3d. Accounts and sessions

- **Passwords.** `src/lib/password.ts` hashes with scrypt (16-byte salt, 64-byte hash) and
  exports the 8–128 character limits. `validateRegistration`, `validateAccountName`,
  `validateAccountEmail` and `validateNewPassword` in `src/lib/rules.ts` enforce name 2–80,
  email at most 254 (stored lowercase) and password 8–128 kept exactly as typed. Google-only
  accounts store the placeholder `google-oauth`, which never matches `verifyPassword`.
- **Sign-in throttling.** `src/lib/login-throttle.ts` keeps a sliding window of events in
  `throttle_events`. `loginAction` checks the account email (5 failures / 15 min) and client
  address (20 / 15 min) before calling `authenticate`, records a failure on a miss, and clears
  the email key on success. Password reset and verification requests use the same storage under
  `reset:` and `verify:` keys respectively (3 per email / 15 min, 10 per address / hour). Accounts
  and address keys are separate, so one bad mailbox does not block another from the same network
  unless the address limit is reached.
- **Sessions.** `createSession` signs `{ uid, exp, sv }` into the httpOnly cookie; `sv` is the
  account's `session_version`. `getCurrentUser` compares it on every request, so bumping the
  column (password change, password reset, Google takeover of an unverified account, sign out
  everywhere) invalidates every old cookie at once while role and name changes still apply live.
  The current device gets a fresh cookie.
- **Password change.** `changePassword` in `src/lib/account.ts` verifies the current password
  for accounts that have one, rejects reusing it, lets a Google-only account set a first
  password, writes the new hash, bumps `session_version` and clears the sign-in lockout.
- **Password reset.** `src/lib/password-reset.ts` stores the SHA-256 hash of a random 32-byte
  token in `password_resets` with a 30-minute expiry. A new request marks older unused tokens
  used. `resetPasswordWithToken` claims the token with a conditional update inside a transaction
  (so two parallel submissions cannot both succeed), sets the password, bumps
  `session_version`, marks the account's tokens used and clears the lockout. The link is queued
  as an `account.password_reset` notification through the existing outbox and is excluded from
  the owner inbox queries (`kind = 'booking.requested'`). It goes by webhook or Resend email; a
  WhatsApp-only setup falls back to the console transport so `npm run notify` prints the link.
- **Email verification.** `src/lib/email-verification.ts` (tokens hashed with the shared
  `src/lib/tokens.ts` helper) stores only the SHA-256 hash of a random 32-byte token in
  `email_verifications` with a 24-hour expiry. Password sign-up creates the account with
  `email_verified_at` NULL, no session, cancels earlier unused tokens and queues an
  `account.email_verification` notification through the outbox; like password resets it is
  excluded from the inbox and falls back to console delivery for `npm run notify`. `loginAction`
  refuses a correct password while the account is unverified and clears the email throttle.
  `verifyEmailWithToken` claims the token with a conditional update, sets `email_verified_at`
  once and marks sibling tokens used. `/verify-email` posts the token in a form, and its resend
  action is rate limited and always returns the same message. Existing accounts are marked
  verified once by `backfillEmailVerified` (`data_migrations` marker
  `email_verified_backfill_v1`), so later sign-ups stay unverified.
- **Google.** The callback refetches Google's keys once when an ID token names an unknown key
  id (key rotation) and caps new display names at 80 characters. A verified account with the
  same email is linked only when it has no `google_sub` yet, and a different `google_sub` is
  refused. An unverified password account with the same email is taken over: the row keeps its
  id, but the password becomes `google-oauth`, the role becomes the requested one, the name
  comes from Google, pending verification and reset tokens are marked used, `session_version`
  is bumped and the email is marked verified. New Google accounts are created with no usable
  password and `email_verified_at` set.
- **Page guards.** `/dashboard` requires `renter`; `/owner*` requires `owner`; `/admin` requires
  `admin`; `/account` and `/checkout/<ref>` require any signed-in user and scope data by user id.

---

## 4. JSON API

| Method | Route | Auth | Notes |
| --- | --- | --- | --- |
| GET | `/api/venues` | public | `q, city, type, capacity` (min guests), `maxCapacity` (max guests), `price, amenity, sort, limit`; `near=lat,lng` adds `distance_km` and sorts by proximity; each venue carries its newest review excerpt |
| GET | `/api/venues/search?q=` | public | Plain-English search: parses city, guests, budget, type, amenities and occasion, applies `capacity` and `maxCapacity` as hard filters, then ranks approved venues (`match_score`) |
| GET | `/api/venues/[slug]/availability?date=` | public | Cached slot states, `closed` and `blocked` flags and price for one day |
| GET | `/api/bookings` | session | Guest's requests as groups; `?scope=owner` for an owner's received requests |
| POST | `/api/bookings` | session (renter) | Requires `Idempotency-Key`; creates a multi-slot request (`full-day` holds all three slots) |

Example:

```bash
curl -X POST http://127.0.0.1:3000/api/bookings \
  -H 'content-type: application/json' \
  -H 'idempotency-key: 3f0c1d2e-4b5a-4c6d-8e9f-10a1b2c3d4e5' \
  -H 'cookie: bmv_session=…' \
  -d '{"venueSlug":"the-amber-banquet","date":"2030-05-14","slots":["morning","evening"],"guests":25}'
```

Responses: `201` created (with `deposit` and `bookingIds`), `200`-style `201` replay with
`Idempotent-Replayed: true`, `400` missing/invalid key or body, `401` signed out, `403` wrong role,
`404` unknown venue, `409` key conflict, slot taken or slots locked, `422` validation failure.

### Idempotency contract

`idempotency_keys (key, user_id, endpoint, request_hash, status, status_code, response)` is keyed by
`(key, user_id)`.

- First call claims the row as `processing`; the response is stored and the row becomes `completed`.
- A retry with the same body returns the stored status and body — no second booking.
- The same key with a different body, or on a different endpoint, returns `409`.
- Validation/booking failures delete the claim, so the client can retry the same key with a
  corrected body.

The body hash is a stable JSON serialisation (object keys sorted at every depth), so key order and
whitespace do not change the identity of a request.

### Plain-English venue search

`src/lib/search.ts` lets a guest type what they need instead of setting every filter, for example
"wedding hall in Bangalore for 300 guests under ₹5 lakhs". `parseVenueQuery` turns the sentence
into a structured intent: city (with aliases such as Bangalore/Bengaluru), named venue type,
guest count, budget per slot (lakhs, crores and `k` are understood), amenities and occasion
(wedding, party, meeting, workshop, shoot, cultural). A guest count is never read as a price:
"under 300 guests" sets capacity 300 and no budget. The hard filters (city, capacity minimum and maximum,
budget, amenity) go to Postgres through `listVenues`. `maxCapacity` is an explicit filter on the
`/venues` form, both venue APIs and `searchVenues`; a venue with capacity above it is excluded.
Each venue read also carries `latest_review`, `latest_review_author` and `review_text` (the
newest review and all review comments joined; the first two are null when there are none),
which drive card excerpts, semantic search and the owner studio cards; the venue page shows a
rating summary and aspect scores above the full reviews. A venue type named in the sentence is a ranking
boost, not a hard filter; only the type filter from the form filters by type. The returned
candidates are then scored by lexical overlap, semantic similarity (`src/lib/semantic.ts`),
occasion/concept match (for example wedding → Banquet hall, Outdoor lawn), the named type, the
requested amenities, a chosen vibe, rating/review signals (counted only when the venue has at
least one review) and capacity fit.
`GET /api/venues/search?q=` returns the parsed intent and each venue's `match_score`; explicit
query parameters override what was parsed. The `/venues` page uses the same function when the
search box is filled or a vibe is chosen, and an explicit sort order still wins over relevance.

`semantic.ts` turns text into a 64-dimension hashed vector of its words plus one dimension for
each related-word concept (`CONCEPT_GROUPS`: "lawn", "garden", "outdoor" and "palm" share the
garden concept; "cheap" and "affordable" share the affordable concept). Cosine similarity of the
query vector and the listing vector is the semantic score. The listing text includes name,
tagline, description, type, city, address, amenities, highlights and `review_text` (all review
comments joined, read by the venue queries), so words in guest reviews also match. Vibes are
scored from the same text against fixed cue lists: three matching cues fill a vibe to 1. A chosen
vibe is a hard filter and a small ranking signal; the venue page shows its strongest vibes in
**The vibe**.

The parser and matcher are deterministic TypeScript with no external AI calls, no embedding key
and no new dependency, so they run the same against Neon and the embedded PGlite test database.
The app keeps its Next.js + Postgres stack: there is no second Python service, MySQL database or
mobile client. Photo-based visual search (matching an inspiration photo with a multimodal
model) is not included; vibe search works from listing text and reviews.

### Similar venues and guest recommendations

`src/lib/recommend.ts` powers two rows with no model call, no key and no new dependency. The same
inputs always give the same ranking, which is what the tests pin down.

- **Similarity.** `venueSimilarity(a, b)` scores six signals from 0 to 1 and adds them with fixed
  weights: city (0.25), type (0.20), price band (0.15), capacity (0.15), amenities (0.15) and
  the features inside the venue (0.10). Price and capacity give full marks for equal values and
  fall to zero when one is half the other (or less). Amenities use the Jaccard overlap of the
  amenity lists. Highlights are tokenised into words (short words, numbers and filler removed)
  and compared as a share of the shorter list, so "Round tables for 300 guests" matches
  "Chairs and round tables". The result is rounded to three decimals; an identical listing scores
  1.000.
- **Guests also liked.** `similarVenues` loads the approved listings and `rankSimilarVenues`
  leaves out the venue itself, pending or rejected listings and anything that shares no signal,
  then orders by similarity, rating (only when the venue has reviews), review count and id. The
  top three appear on the venue page as `VenueCard`s.
- **Recommended for you.** `recommendedForGuest` takes the venues of the guest's pending and
  confirmed requests (cancelled, declined and expired requests do not count), weights each by
  its number of request rows, and averages the similarity of every other approved venue to
  them. Other guests who share at least one booked venue with this guest add a collaborative
  signal: each peer's share of live bookings is weighted by overlap, and when that signal
exists the score is 75% content and 25% collaborative. Venues the guest already asked for are
  left out; ties use the same order as above. The guest dashboard shows the top three when the
  list is not empty.

### Event assistant, pricing and listing tools

- **Event assistant** (`src/lib/concierge.ts`, `/assistant`). `planEvent` parses the guest's
  sentence with `parseVenueQuery`, merges the explicit city, guests, budget, type and occasion,
  and asks for the missing essentials (guests, and a city/budget/plan) instead of guessing.
  When the plan is clear it calls `searchVenues` and, if a date is given, checks each venue's
  open weekday, owner block and taken slots for that date. Only venues with a free slot stay,
  each pick carries its free slots and plain reasons (capacity, city, price, matched amenities,
  rating), and the top three are returned with a reply sentence. A date in the past or a
  malformed date becomes a question, not a check.
- **Dynamic pricing** (`src/lib/pricing.ts`, owner studio **Smart pricing**). `suggestPrice`
  starts from the listed price and adds fixed factors: weekday (Friday +8%, Saturday +15%,
  Sunday +5%), season (+10% November–February, -10% June–September monsoon), lead time (+10%
  within 6 days, +4% within 20 days, -6% beyond 60 days), demand near the date (live bookings
  at the venue in a ±3-day window: +12% for 6+, +6% for 3–5, +2% for 1–2, -10% for 0) and a
  fixed auspicious wedding date list (+12%). The factor is clamped to 0.75–1.30, the price is
  rounded to the nearest ₹500 and reasons are returned for the table. `venuePricingForecast`
  reads live demand for the next open days. It is guidance only: bookings still charge the
  listed price.
- **Listing draft** (`src/lib/onboarding.ts`, add-venue form). `draftListingFromNote` extracts
  type, city, capacity, price (₹, Rs, k, lakh-style numbers), amenities, features inside the
  venue, name, tagline and a description (padded to the listing minimum) from a rough note. The
  form opens with those values as editable defaults; the owner still reviews and edits every
  field before submitting, and the listing goes through moderation as before.
- **Cover photo score** (`src/lib/photo-score.ts`, `PhotoQualityMeter.tsx`). On file pick the
  browser downsamples the image on a canvas, converts it to grey pixels and calls the pure
  `scorePhoto`: resolution (1.5 MP fills it), lighting (mid-bright target), contrast (standard
  deviation), sharpness (average absolute Laplacian) and composition (centre/outer separation),
  weighted 15/20/20/35/10, with advice for weak areas. Unit tested with synthetic pixels.

### Review aspects and trust checks

- **Review aspects** (`src/lib/sentiment.ts`, venue page). Reviews are split into clauses on
  punctuation and "but". A clause that mentions an aspect keyword (Catering, Acoustics, Staff,
  Cleanliness, Parking, Value, Ambience, Access) votes with its positive/negative words; a word
  after "not", "no", "never" or similar flips its sign. Score = 3 + 2 × (positive − negative) /
  (positive + negative), clamped to 1–5 and rounded to one decimal, with the mention count.
  Aspects appear as chips above the reviews; the guest's overall star rating is unchanged.
- **Contact details in notes** (`src/lib/trust.ts`). `findContactInfo` detects phone numbers
  (including +91 and spaced forms), email addresses, links, domains and UPI-style handles.
  `createBookingRequest`, `createBookingGroup` and `POST /api/bookings` (422) refuse a note that
  contains them with a clear message, so guests and owners keep bookings and payments on the
  platform.
- **Cancellation risk** (`src/lib/trust.ts`, owner studio requests). `bookingRisk` adds fixed
  factors to a 0–100 score: event within 3 days +15, booked over 45 days ahead +10, new account
  (<7 days) +15 or <30 days +8, each prior cancelled/expired request +12 (cap 36), no history
  +10, each earlier live booking −5 (min −15), confirmed but deposit uncollected +15, deposit
  paid −10, and a high-value total (≥₹1,00,000) +10. Bands: 60+ high, 30+ medium. The owner
  studio shows medium/high risk with its reasons on pending requests.
- **Duplicate listings** (`src/lib/trust.ts`, admin queue). A pending listing is flagged when
  another listing has the same normalised name, a near-identical name in the same city (name
  word overlap ≥ 0.8) or a very similar description (embedding cosine ≥ 0.9). The admin queue
  also warns when a listing description contains contact details.

---

## 5. Redis keys

| Key | Type | TTL | Purpose |
| --- | --- | --- | --- |
| `bmv:lock:<venueId>:<date>:<slot>` | string token | 10 s | Mutual exclusion for one slot during a booking write |
| `bmv:avail:<venueId>:<date>` | JSON | 15 s | Availability snapshot for the page and API |

`REDIS_PREFIX` changes the `bmv` prefix so several environments can share one Redis. Release uses a
Lua compare-and-delete against the lock token. Without `REDIS_URL` the same interface is backed by a
process-local map: correct for one process (local dev, tests, a single container), not across
replicas. The database constraint keeps correctness in that case.

---

## 6. Data model

```
users              id, name, email (unique on lower(email)), password_hash, role, whatsapp_phone,
                   google_sub (unique when set, Google account id), session_version (default 0,
                   bumped to revoke old cookies), email_verified_at (set on confirmation or
                   Google sign-in; null blocks password sign-in), created_at
venues             id, owner_id → users, slug UNIQUE, name, tagline, description, type, city,
                   address, capacity, price_per_slot, amenities (JSON text), highlights (JSON
                   text list of owner-listed features inside the venue), image, open_weekdays
                   (comma-separated weekday numbers, all seven by default),
                   latitude, longitude, status: pending|approved|rejected
bookings           id, venue_id → venues, renter_id → users, date, slot, guests, total,
                   group_id, status: pending|confirmed|declined|cancelled|expired,
                   payment_status: unpaid|authorised|paid|refunded, note,
                   expires_at (UTC deadline for a live hold; null once confirmed)
payments           id, booking_id UNIQUE → bookings, provider, reference UNIQUE, amount,
                   currency, status: authorised|paid|refunded|failed, paid_at,
                   provider_order_id, provider_payment_id (hosted order/session and payment
                   handles: Razorpay order/payment ids, Stripe session/PaymentIntent ids)
payouts            id, booking_id UNIQUE → bookings, owner_id → users, amount,
                   status: pending|paid|cancelled, reference UNIQUE, paid_at,
                   paid_by → users (admin who settled a manual transfer),
                   last_error (reason the last provider transfer failed)
payout_accounts    user_id PK → users, method: bank|upi, holder_name, phone,
                   account_number, ifsc, upi_id, updated_at
payout_events      id, transfer_id, event, payout_id, outcome, created_at
                   (append-only payout webhook audit)
settings           key PK, value, updated_at (commission_bps holds the flat rate in basis points)
payment_events     id, reference, type, duplicate, created_at (append-only delivery audit)
idempotency_keys   key + user_id (PK), endpoint, request_hash, status, status_code, response
notifications      id, user_id → users, kind: booking.requested|account.password_reset|
                   account.email_verification, dedupe_key, subject, body, action_url,
                   status: pending|sent|failed, attempts, last_error, created_at, sent_at,
                   read_at, UNIQUE(user_id, kind, dedupe_key)
password_resets    id, user_id → users, token_hash UNIQUE (SHA-256 of the link token),
                   expires_at, used_at, created_at
email_verifications id, user_id → users, token_hash UNIQUE (SHA-256 of the link token),
                   expires_at, used_at, created_at
data_migrations    name PK, applied_at (one-time data fixes, e.g. email_verified_backfill_v1)
throttle_events    id, identifier (e.g. login:email:a@b.c, login:ip:…, reset:email:…, verify:email:…),
                   created_at
venue_blocks       id, venue_id → venues, date, reason, created_at, UNIQUE(venue_id, date)
reviews            id, venue_id, user_id, rating 1–5, comment, UNIQUE(venue_id, user_id)
```

Indexes that carry weight:

- `bookings_live_slot` — partial unique index on `(venue_id, date, slot)` where the status is
  `pending` or `confirmed`. Double booking is impossible at the storage layer.
- `bookings_group` — groups rows created by one request.
- `bookings_hold_expiry` — partial index on `expires_at` where `status = 'pending'`, so the
  sweeper scans only live holds.
- `notifications_outbox` — `(status, id)`, the delivery run's queue order.
- `notifications_unread` — partial index on `user_id` where `read_at IS NULL`, for the badge.
- `payments.reference` — webhook idempotency key.
- `payouts.booking_id` — one payout per booking, so a retried capture cannot queue it twice;
  `payouts_owner` covers the owner studio's pending/paid totals.
- `payment_events (reference, id)` — the delivery audit trail for one payment.
- `idempotency_keys (key, user_id)` — booking API replays.

Migrations run on boot. `openDb` calls `applySchema` before the app serves any request; every
statement is `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`, so it is safe to run on
every cold start and creates a fresh database in one step. Boot then backfills rows that predate a
feature: `backfillHoldExpiry` gives legacy pending requests their `expires_at` deadline from
`created_at`, `backfillCoordinates` fills missing venue coordinates, and
`backfillRequestNotifications` queues an owner inbox row for pending requests that have none. A
Postgres database is not migrated in place from the old SQLite file; a new deployment starts on
the Postgres schema.

---

## 7. Location and maps

- `venues.latitude` / `longitude` are stored per listing. The seeded venues use their real
  neighbourhoods: Indiranagar (12.9719, 77.6412), Lower Parel (18.9986, 72.8258), Koregaon Park
  (18.5362, 73.8940), Jayanagar (12.9250, 77.5938), Secunderabad (17.4399, 78.4983), ECR
  Injambakkam (12.9165, 80.2530), Rang Sagar Udaipur (24.5720, 73.6790), HSR Layout (12.9121,
  77.6446).
- `haversineKm` computes great-circle distance; `GET /api/venues?near=…` returns and sorts by it.
- The venue page embeds OpenStreetMap's keyless `export/embed.html` view and links to the location.
- New listings are geocoded server-side through OpenStreetMap Nominatim (`GEOCODING_ENABLED=false`
  turns the network call off). Any failure falls back to the city centre, so publishing never
  depends on the geocoder.

---

## 8. Seed data

On an empty database the seed creates 6 users, 8 venues across 6 cities (6 approved, 2 pending),
2 bookings and 3 reviews. The confirmed booking carries a settled ₹4,625 deposit so the owner
studio and guest dashboard show realistic payment state. All data is demo content; the addresses,
cities and coordinates are real places.

---

## 9. Environment

| Variable | Required | Effect |
| --- | --- | --- |
| `DATABASE_URL` | production | Postgres connection string (Neon, RDS, local); schema and indexes are created on start |
| `PGLITE_PATH` | no | Directory for embedded PGlite when `DATABASE_URL` is unset, defaults to `data/pgdata` |
| `SESSION_SECRET` | production | HMAC key for session cookies |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | for Google sign-in | OAuth client for the Continue with Google flow on `/login` and `/register` |
| `GOOGLE_REDIRECT_URI` | no | Fixed Google callback URL; defaults to the request host plus `/api/auth/google/callback` |
| `REDIS_URL` | no | Enables Redis locks/cache; otherwise in-process |
| `REDIS_PREFIX` | no | Key namespace, defaults to `bmv` |
| `PAYMENTS_ENABLED`, `PAYMENT_PROVIDER`, `PAYMENT_WEBHOOK_SECRET` | no / webhooks | Deposit slice |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | for Razorpay | Create one checkout order per deposit group |
| `RAZORPAY_WEBHOOK_SECRET` | for Razorpay webhooks | Verify `X-Razorpay-Signature` on `POST /api/payments/webhook` |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | for Stripe | Create one Checkout Session per deposit group; verify `Stripe-Signature` on `POST /api/payments/webhook` |
| `APP_URL` | no | Public base URL for Stripe's return links, password reset links and email verification links; defaults to the request host |
| `PAYOUT_PROVIDER` | no | `demo` (default, settles locally) or `razorpayx` (sends owner payout transfers) |
| `RAZORPAYX_KEY_ID`, `RAZORPAYX_KEY_SECRET` | for RazorpayX payouts | Create one payout transfer per due payout in `npm run payouts` |
| `RAZORPAYX_ACCOUNT_NUMBER` | for RazorpayX payouts | Platform payout account number that funds the transfers |
| `RAZORPAYX_WEBHOOK_SECRET` | for RazorpayX webhooks | Verify `X-Razorpay-Signature` on `POST /api/payouts/webhook` |
| `S3_*` | no | Cover-photo uploads |
| `GEOCODING_ENABLED` | no | `false` skips Nominatim when creating a listing |
| `BOOKING_HOLD_HOURS` | no | How long a pending request holds its slots, in hours; defaults to `48` |
| `NOTIFY_WEBHOOK_URL` | no | HTTP endpoint that receives one JSON notification per delivery; unset prints instead |
| `RESEND_API_KEY`, `NOTIFY_EMAIL_FROM` | for email | Resend email delivery for the outbox; used only when `NOTIFY_WEBHOOK_URL` is unset |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID` | for WhatsApp | WhatsApp Cloud API template messages for the outbox; used only when the webhook and Resend are unset |

See `.env.example`.

---

## 10. Testing

`npm test` runs 317 tests over 81 suites with the Node test runner against an in-memory Postgres
fixture (PGlite, `tests/support/fixture.ts`): booking rules, multi-slot grouping, slot locks (expiry,
token ownership, partial-acquire rollback), availability cache, idempotency claims/replays/conflicts,
geo maths and geocoding fallbacks, deposits and webhook replay, the Razorpay and Stripe adapters
(stubbed HTTP, signature checks), uploads (local HTTP stub),
moderation visibility, hold expiry (deadlines, whole-group release, deposits refunded once, and
schema re-apply idempotency and the live-slot unique index), and notifications (one row per request, owner
only, per-user read state, once-only delivery, retries and the attempt limit, boot backfill,
Resend and WhatsApp transports with a stubbed HTTP call, WhatsApp number validation), and venue
administration (listing edits, ownership checks, calendar blocks rejecting requests and freeing
the date again), recurring open weekdays (parsing, validation, rejecting requests on closed days)
and full-day holds (expansion to three slots, clash with a single-slot hold, rollback), plain-English
venue search (intent parsing, aliases, budget units, guest counts kept out of prices, type boost
versus type filter, review-weighted rating, hard filters, relevance ranking, pending listings hidden), payout
accounts (validation, upsert, ownership) and payout transfers (stubbed RazorpayX HTTP: payload,
transfer id stored once, failure keeps the row pending with its error, missing account, missing
credentials, demo and other providers) and payout webhooks (payload parsing, failure and
reversal reopening a payout for retry, refunded booking cancelling it instead, stale events and
manual settlements ignored, processed marking paid once), account security (name/email/password
limits, passwords kept untrimmed, sliding-window login throttling per email and address with
window recovery and clearing, password change for password and Google-only accounts, session
version bumps, reset tokens hashed and single-use with expiry, superseding links and rate limits,
email verification tokens hashed and single-use with expiry, resends rate limited and quiet about
unknown or verified emails, verification links kept out of the inbox, Google takeover of an
unverified account removing its password and cancelling pending links, new Google accounts
verified, one-time backfill of existing accounts, Google linking conflicts and key rotation
refetch), deterministic intelligence features (semantic vectors and concepts, review text in the
match, vibe extraction and filter, event assistant questions/shortlist/budget/availability/date
validation, pricing factors/clamps/rounding/forecast/demand, listing drafts, review aspects and
negation, contact detection and a refused note, cancellation risk bands and reasons, duplicate
listing flags, cover photo scoring) and the collaborative recommendation lift.

Not covered automatically: a live Redis server (the adapter is unit-tested with a stub and the
in-memory client; point `REDIS_URL` at Redis for an integration run), the public Nominatim endpoint,
a real PSP and a real S3 bucket.

---

## 11. Scaling notes

The design keeps three independent guarantees: Redis serialises concurrent requests, Postgres's
partial unique index `bookings_live_slot` (`CREATE UNIQUE INDEX … WHERE status IN
('pending','confirmed')`) makes a double booking impossible in the database, and idempotency keys
make retries safe. Because the database is Postgres, multiple app replicas (for example Vercel
serverless functions) share one consistent store; set `REDIS_URL` as well so slot locks and the
availability cache are shared across them. Without Redis the in-process lock still covers a single
process, and the unique index keeps correctness.
