# BookMyVenue — venue booking platform

A free, open marketplace for community spaces: banquet halls, rooftops, cafés, studios,
community halls and lawns that sit empty for most of the week.

This repository started as the Phase 1 MVP and now carries the booking-platform core: accounts,
listings, multi-slot availability, an owner-side booking flow, a JSON booking API with idempotency,
Redis-backed slot locking, deposits, object storage and keyless maps. It also carries deterministic
intelligence features that need no model or API key: semantic search over listing text and
reviews, vibe filters, an event assistant, similar-venue and guest recommendations, dynamic
pricing guidance, listing drafts from a rough note, cover photo scoring, review aspect scores and
trust checks. It runs with one command and no API keys. See [ARCHITECTURE.md](ARCHITECTURE.md)
for the design and data model.

> Phase 1 rule from the project brief: anyone can contribute in any stack — if it is good, we
> merge it. See [Contributing](#contributing) for the branch + PR workflow.

---

## What it does

**For guests**

- Sign up or sign in with email and password, or with Google
- Reset a forgotten password by email link; change or add a password and sign out on every
  device from **Account settings**
- Browse every approved venue with photos, capacity, per-slot price and amenities
- Describe what you need in plain English ("wedding hall in Bangalore for 300 guests under ₹5 lakhs") and get ranked matches; semantic matching reads the description, amenities, features and guest reviews too
- Pick a **Vibe** (garden, rooftop, cosy, elegant, industrial, minimal, vibrant, romantic) to filter and rank spaces by the feel they give
- Ask the **Event assistant** at `/assistant`: it asks for missing details, shortlists matching spaces and checks live availability for a date, showing the free slots
- See **Guests also liked** on every venue page: other approved spaces ranked by city, type, price
  range, capacity, amenities and the features inside the venue
- Guests with a pending or confirmed booking get a **Recommended for you** row on the guest
  dashboard, based on the spaces they have asked for and what guests with similar taste booked
- Read **aspect scores** on the venue page (Catering, Acoustics, Staff, Cleanliness, Parking, Value, Ambience, Access) extracted from the guest reviews
- Filter by city, space type, minimum and maximum guests, maximum price, amenity and sort
  order
- See each venue's rating, review count and newest guest review excerpt on its card; open the
  venue for the features inside the venue (chairs, Wi-Fi, power backup and more), the amenities,
  a rating summary and every guest review; owners see the rating and newest review in the owner
  studio
- See a 7-day availability grid per venue — morning, afternoon and evening slots
- Request one or more slots for the same day in a single request, with guest count and a note
- Request a full day — all three slots as one group, billed as three slots
- See each venue on an OpenStreetMap map, and sort search results by distance from a point
- Track requests and bookings in a guest dashboard, cancel when plans change
- Pay a confirmed booking's 25% deposit at `/checkout/<reference>`; the demo provider settles it
  locally, a real provider hands off to its hosted checkout
- Leave a star rating and a review on any live venue (guest accounts only)

**For venue owners**

- Publish a listing with photos, description, capacity, price and amenities
- **Draft a listing from a rough note**: paste a few lines and the add-venue form fills in type, city, capacity, price, amenities, features, tagline and a description to check and edit
- List the features inside the venue (chairs, Wi-Fi, power backup and more) so guests can picture
  the space; they appear in the **Inside the venue** section of the venue page
- **Cover photo score** in the add and edit forms: sharpness, lighting, contrast, resolution and composition, with simple advice
- **Smart pricing** in the owner studio: suggested rates for the next open days from weekday, season, lead time, local demand and auspicious wedding dates (guidance only; bookings still use the listed price)
- **Risk note** on pending requests: a 0–100 cancellation/no-show score from lead time, account age, guest history, deposit state and booking value, with plain reasons
- Edit a listing after publishing, set which weekdays it is open and block whole dates on the
  calendar
- Every new listing enters a moderation queue before it appears in search
- Accept or decline a whole multi-slot request; confirmed bookings block those slots
- Get a notification the moment a guest requests a slot — in the owner studio inbox and
  through the delivery outbox
- See live listings, pending requests, confirmed bookings and confirmed revenue at a glance
- Save bank or UPI payout details; `npm run payouts` can send due payouts through RazorpayX

**For moderators**

- Review the listing queue and approve or reject submissions
- See **possible duplicate listings** (same name, near name in the same city, very similar description) and **contact details in a description** before approving
- Platform stats: live venues, pending listings, owner/guest counts, bookings, confirmed GMV
- Recent booking activity across the marketplace

### Booking rules (enforced server-side)

| Rule | Where |
| --- | --- |
| One live booking per venue + date + slot | Postgres partial unique index **and** an explicit check in the action |
| Slot must be one of the three standard slots | `createBookingAction` |
| Date must be today or later | `createBookingAction` |
| Guests must be between 1 and the venue capacity | `createBookingAction` |
| Only guests (`renter`) can book; only the owning venue's owner can answer a request | `createBookingAction`, `respondToBookingAction` |
| Only approved venues are visible publicly | `getVenueBySlug` + page guard |
| Only admins can moderate; only owners can list venues | `requireUser` role checks in pages and actions |
| One request holds 1–3 distinct slots on one date; the rows share a group and settle together | `validateSlotBooking`, `createBookingGroup` |
| An unanswered request holds its slots only for a window (48h by default), then expires and frees them | `src/lib/expiry.ts` |
| Retrying `POST /api/bookings` with the same `Idempotency-Key` returns the original booking | `src/lib/idempotency.ts` |
| Concurrent requests for a slot are serialised by a Redis lock before the insert | `src/lib/slots.ts` |
| A date blocked by the owner rejects new requests | `blockVenueDate`, `createBookingGroup`, `POST /api/bookings` |
| A closed weekday rejects new requests with a clear message | `isVenueClosedOn`, `validateSlotBooking`, `POST /api/bookings` |
| A full-day request holds all three slots as one group; a clash on any slot rolls the day back | `normaliseSlots`, `createBookingGroup` |
| Only the owning owner can edit a listing or block dates on it | `updateVenue`, `blockVenueDate`, `unblockVenueDate` |

Server actions and the JSON API both call the same rule functions, so all of the above runs on the
server — the UI never decides permissions, and neither entry point can drift from the other.

### JSON API

| Method | Route | Auth | Notes |
| --- | --- | --- | --- |
| GET | `/api/venues` | public | Filters (`capacity` min guests, `maxCapacity` max guests) plus `near=lat,lng` for distance sorting; includes the newest review excerpt |
| GET | `/api/venues/search?q=` | public | Plain-English venue search with parsed intent, semantic match over listing text and reviews, `vibe` filter, `maxCapacity` max-guests filter, `match_score` and the newest review excerpt |
| GET | `/api/venues/[slug]/availability?date=` | public | Slot states, `closed` and `blocked` flags and per-slot price for one day |
| GET | `/api/bookings` | session | Guest's requests as groups; `?scope=owner` for received ones |
| POST | `/api/bookings` | session (guest) | Multi-slot request, requires `Idempotency-Key`; `slots: ["full-day"]` holds all three slots |
| POST | `/api/payments/checkout` | session (guest) | Opens/reuses the deposit checkout for `{ groupId }` |
| GET | `/api/health` | public | Database check (`select 1`) and which integrations are on, by name only; `200` when healthy, `503` when the database does not answer |

```bash
curl -X POST http://127.0.0.1:3000/api/bookings \
  -H 'content-type: application/json' \
  -H 'idempotency-key: 3f0c1d2e-4b5a-4c6d-8e9f-10a1b2c3d4e5' \
  -H 'cookie: bmv_session=…' \
  -d '{"venueSlug":"the-amber-banquet","date":"2030-05-14","slots":["morning","evening"],"guests":25}'
```

A replay returns the stored `201` with `Idempotent-Replayed: true`; reusing a key with a different
body is `409`. Validation errors are `422`, a taken or locked slot is `409`.

### Demo data, and real data

The demo marketplace is for local development only. On an empty database, and only when demo data
is on, the seed creates 6 users, 8 venues (6 approved, 2 pending) across 6 cities, 2 bookings and 3
reviews. The confirmed booking already has its settled ₹4,625 deposit. Venue addresses, cities and
coordinates are real places; everything else is demo content.

Demo data is on when `NODE_ENV` is not `production` and off in production, so a deployed database
starts empty and fills with real listings, guests and payments only. `SEED_DEMO_DATA=true` turns the
seed back on, and `SEED_DEMO_DATA=false` turns it off locally:

| `NODE_ENV` | `SEED_DEMO_DATA` | Demo data |
| --- | --- | --- |
| anything else | unset | on |
| `production` | unset | off |
| any | `true` / `yes` / `1` | on |
| any | `false` / `no` / `0` / `off` | off |

The default `demo` payment provider and its `demo_seed_*` references are local stand-ins. Point a
deployed instance at a real provider with `PAYMENT_CHECKOUT_URL` and `PAYMENT_WEBHOOK_SECRET`; see
[Deposits and payment webhooks](#deposits-and-payment-webhooks).

---

## Stack

- **Next.js 15** (App Router, React 19, server components + server actions)
- **TypeScript** in strict mode
- **Postgres** via `pg` — `DATABASE_URL` in production (Neon), with embedded PGlite
  (`@electric-sql/pglite`) locally so the app still runs with zero setup
- **Redis** via `ioredis` for distributed slot locks and a short availability cache, with an
  in-process fallback so local development needs no server
- **OpenStreetMap** embed and Nominatim geocoding — maps without an API key
- **Hand-written CSS design system** (`src/app/globals.css`) — no UI framework to fight
- **scrypt** password hashing and signed, httpOnly session cookies (`node:crypto`)
- **Sign in with Google** (optional) — OAuth 2.0 authorisation-code flow with ID-token verification
  in `node:crypto`; off until `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set

No third-party accounts, no API keys, nothing to configure to run it locally.

---

## Quick start

```bash
npm install
npm run dev
```

Open <http://127.0.0.1:3000>. The Postgres schema is created and the demo data seeded on the first
request in an embedded Postgres (PGlite) under `data/pgdata` (git-ignored), or in the database
from `DATABASE_URL` when it is set.

Other scripts:

```bash
npm test            # rule tests against an in-memory Postgres (PGlite) fixture
npm run build       # production build (type checking included)
npm run start       # serve the production build
npm run typecheck   # tsc --noEmit
npm run test:e2e    # build + Playwright booking loop on a throwaway local database
npm run notify      # flush queued notifications (cron-friendly)
npm run payouts     # settle payouts for events that have happened
```

### Demo accounts (local development only)

Seeded with password `Password123!`

| Role | Email |
| --- | --- |
| Guest | `renter@bookmyvenue.com` |
| Venue owner | `owner@bookmyvenue.com` |
| Venue owner | `dev@bookmyvenue.com` |
| Moderator | `admin@bookmyvenue.com` |

The seed also includes six live venues across six cities, two listings waiting in the moderation
queue, three reviews and two bookings (one confirmed with its deposit settled) so every dashboard
has something in it. These accounts do not exist in production.

### Try the full loop

1. Sign in as `renter@bookmyvenue.com` → open a venue → request two slots at once.
2. Sign in as that venue's owner (`owner@bookmyvenue.com` or `dev@bookmyvenue.com`) → **Owner
   studio** → accept the request. The deposit is now due, not charged.
3. Back as the guest, open **My bookings** → **Pay deposit** → pay on the checkout page. The
   owner studio then shows the deposit received and the payout queued.
4. Sign in as `admin@bookmyvenue.com` → approve a listing from the moderation queue.
5. Still as the admin, set a commission (for example 10%) and mark the queued payout complete with
   any reference. The owner studio now shows that payout as paid, net of the commission.
6. Try requesting the same slot twice — the second request is rejected with a clear message.

### Demo script (about 5 minutes)

Use this run to show the product and the server rules behind it. Open the browser and the terminal
side by side. Start from a clean local database (`npm run dev`) so the demo accounts exist.

| Time | Account | Do this | Show this |
| --- | --- | --- | --- |
| 0:00 | Guest `renter@bookmyvenue.com` | Open `/venues`, search "rooftop in Bangalore for 100 guests under ₹1 lakh" | Plain-English search parses the intent; results show match score |
| 0:30 | Guest | Open a venue, pick a future date, request two slots | Live slot grid, price and deposit preview |
| 1:00 | Guest | Submit a second request for the same date and slot | Clear rejection message for the overlap |
| 1:30 | Owner `owner@bookmyvenue.com` | Sign in, open **Owner studio** | The new request is listed with its slots and guest count |
| 2:00 | Owner | Accept the request | Deposit becomes due, payout is queued; request notifications are recorded |
| 2:30 | Guest | **My bookings** → **Pay deposit** | Hosted checkout or demo settlement; deposit is now paid |
| 3:00 | Owner | Refresh **Owner studio** | Deposit received, payout queued with commission shown |
| 3:30 | Admin `admin@bookmyvenue.com` | Approve a listing in the moderation queue | Pending listing becomes live on `/venues` |
| 4:00 | Admin | Set commission to 10%, mark the payout complete with a reference | Owner studio shows payout paid, net of commission |
| 4:30 | Terminal | `curl -s http://127.0.0.1:3000/api/health` | Database `ok`, integrations listed by name |
| 4:45 | Terminal | `npm test` | Rule tests pass in a few seconds |

Screenshots of this run are in [Screenshots](#screenshots) below.

---

## Screenshots

Real screenshots of the app running on a local production build (`npm run screenshots`), against
the demo seed in a throwaway database. The script drives the full booking loop in a browser, so
the owner studio and admin ledger show a paid deposit and a settled payout.

**Search results** — plain-English query parsed for city, type and guest count; results show the
match score.

![Search results for "banquet hall in Bengaluru for 300 guests"](docs/screenshots/search-results.png)

**Slot grid and booking form** — the venue page sidebar with the three slots, full-day option,
guest count and note.

![Slot grid and booking form on The Amber Banquet venue page](docs/screenshots/slot-grid.png)

**Owner studio** — confirmed bookings after the guest paid the 25% deposit; the payout shows as
paid out.

![Owner studio confirmed bookings showing a deposit received and payout paid out](docs/screenshots/owner-studio.png)

**Admin payment ledger** — every booking with its deposit, commission split, payout state and
transfer reference.

![Admin payments and payouts ledger](docs/screenshots/admin-ledger.png)

**`/api/health` output** — database check and the integration names that are switched on.

![Response from GET /api/health](docs/screenshots/health.png)

Regenerate them with `npm run screenshots` (reset the throwaway database, build, run the browser
script).

---

## Tests

`npm test` runs 321 tests in 81 suites with Node's built-in test runner (`node:test`) via `tsx`,
against a disposable in-memory Postgres database (PGlite) built from `tests/support/fixture.ts`. The demo seed
is not touched.

Business rules live in `src/lib/rules.ts` and are imported by both the server actions and the tests,
so there is one implementation to keep honest:

- A second live request for the same venue, date and slot is rejected (rule check **and** the
  `bookings_live_slot` partial unique index)
- Cancelling or declining frees the slot again; only the booking guest can cancel
- Past dates, impossible calendar days, unknown slots and guest counts outside `1..capacity` are
  rejected
- One to three slots can be held by a single request; a clash on any slot rolls the whole group back
- Slot locks expire, are released on failure, and only the owner token can release them
- Availability caching, idempotency claims/replays/conflicts, haversine distance and geocoder
  fallbacks
- Only the owning venue's owner can answer a request, and only while it is pending
- Pending and rejected listings stay out of search and 404 for guests, other owners and visitors,
  while the owning venue and moderators can still preview them
- Registration validation, case-insensitive duplicate email detection and scrypt password checks
- Plain-English search: city, guests, budget and occasion parsing; a maximum guest count is a
  hard filter in the listing query and the smart search; venue reads return the newest review
  comment and author (null when there are no reviews) for the card excerpts
- Recommendations: similarity scores city, type, price band, capacity, amenities and the features
  inside the venue with fixed weights, so identical listings score 1 and one missing signal drops
  the score; highlights match by shared words, not exact lines; "Guests also liked" ranks the
  closest approved venues, skips the venue itself and pending listings, and breaks ties by rating,
  review count then id; guest picks average similarity across pending and confirmed requests,
  ignore cancelled, declined and expired ones, leave out booked venues, stay separate per guest
  and come back in the same order every time; other guests with shared bookings add a 25%
  collaborative lift only when that evidence exists; the demo seed feeds both rows
- Semantic search and vibes: text embeds deterministically into a 64-dimension hashed vector with
  related-word concepts, cosine similarity ranks related listings and guest reviews higher, a
  review can lift a venue, and a chosen vibe filters to listings with matching cues (and ranks by
  semantic match); the search API and `/venues` carry the vibe
- Event assistant: asks for guests and a city/budget/plan when the request is vague, ranks
  matching venues with the budget and guest filter, checks live availability for a date (closed
  weekday, owner block, taken slots), returns only venues with a free slot, lists the free slots
  and reasons, turns a past or malformed date into a question, and reports no free venue clearly
- Dynamic pricing: weekday, season, lead-time, demand and auspicious-date factors, +30% and
  -25% clamps, ₹500 rounding, deterministic repeats, demand counted from live bookings around
  the date, and a forecast of the next open days
- Listing drafts: rough notes fill type, city, capacity, price (₹, k, per slot), amenities,
  features, name, tagline and a description that meets the listing minimum; empty and short notes
  still give usable defaults
- Review aspects: positive and negative clauses score aspects from 1 to 5 with mention counts,
  negation flips a word, neutral mentions score 3, reviews without aspects and empty text return
  no aspects
- Trust: phone, email and link detection ignores prices and dates; a booking note with contact
  details is refused and holds nothing; cancellation risk scores lead time, account age, history,
  deposit and value with low/medium/high bands and reasons, including a real booking with the
  guest's history; duplicate names, near names in one city and near-identical descriptions are
  flagged, and database duplicate lookup works
- Cover photo score: a flat small photo scores low with advice, a sharp high-contrast photo scores
  high, resolution fills at 1.5 MP and the same pixels always give the same score
- Google sign-in: the redirect carries the callback and state, the state cookie round-trips, the
  ID token signature and claims (issuer, audience, expiry, verified email) are checked, a new
  Google account gets no usable password and is already verified, a matching verified email
  links to the existing account and keeps its role and password, a matching unverified account
  is taken over with its password, role and pending links reset, a different existing Google
  link is refused, and a rotated key triggers one key refetch
- Account security: name, email and password length limits; passwords keep their spaces; login
  throttling blocks an account after five failures, clears on success and recovers when the
  window passes; client addresses have their own limit; password change checks the current
  password, rejects a repeated password, works without one for Google-only accounts, bumps the
  session version and lifts a lockout; reset links are hashed, single-use, expire after 30
  minutes, invalidate earlier links, stay out of the inbox and are rate limited
- Email verification: a new password account starts unverified and queues a hashed, single-use
  24-hour link that stays out of the inbox; invalid, expired and reused links are refused; a new
  request cancels the old link; resends are rate limited and quiet about unknown or verified
  emails; Google takes over an unverified account and new Google accounts are verified;
  existing accounts are backfilled as verified once
- A booking request queues exactly one owner notification, read state is per owner, and the
  outbox delivers each one once, retries failures and parks them after the attempt limit;
  the Resend and WhatsApp transports send with a stub and keep a rejected row pending, and
  WhatsApp numbers are validated before they are saved
- A deposit checkout is only opened for the guest who made the request, reopening it reuses the
  same payments, paying it captures every slot once, logs the webhook delivery and queues the
  owner payout; refunds cancel a pending payout and the sweep settles only past events
- The Stripe adapter creates one session per deposit group with form-encoded paise amounts,
  checks `Stripe-Signature` with a timestamp tolerance, captures on a paid completed session and
  refunds on `charge.refunded`, rejecting wrong amounts, currencies and providers
- The commission setting is stored in basis points, parsed from the percentage an administrator
  types, capped at 50%, and applied when a deposit is captured so a later rate change never
  rewrites an existing payout; the admin ledger shows the split, totals the commission and marks
  a manual payout complete once, with its transfer reference
- An owner edits only their own venue (name, price, capacity, amenities, features inside the
  venue, photo, open days) and blocks dates on it; a blocked date rejects new single and
  multi-slot requests and queues no notification, removing the block frees the date, and another
  owner gets a not-found error
- Features inside the venue keep their order, drop blanks and case-insensitive duplicates, need
  2 to 80 characters each, cap at 12 items, and read back as an empty list when none are saved
- A venue closed on a weekday rejects validation and booking attempts with a clear message and
  holds nothing; a full-day request expands to one group with a row for every slot, clashes with
  a single-slot hold and rolls the whole day back
- Bank and UPI payout details are validated and saved once per owner; the RazorpayX sweep with
  a stubbed HTTP call sends a due payout once, stores the transfer id, marks it paid for the
  owner studio and admin ledger, keeps a failed transfer pending with its error, records a
  missing account, refuses to run without credentials, and still settles locally with `demo`
- RazorpayX payout webhooks parse the payout entity and its reason; `payout.failed`,
  `payout.reversed` and `payout.rejected` reopen a paid payout so the next sweep retries, a
  refunded booking's payout is cancelled instead, late events for an old transfer and manual
  settlements are ignored, and `payout.processed` marks a pending payout paid once

### End-to-end test (Playwright)

`npm run test:e2e` builds the app, starts it on `http://127.0.0.1:3100` against a throwaway
PGlite database seeded with the demo accounts, and runs one browser test:

1. The guest signs in, searches "banquet hall in Bengaluru for 300 guests" and opens the venue.
2. The guest requests the morning slot; the request lands on **My bookings**.
3. A second request for the same date and slot is rejected with "That slot was just taken".
4. The owner sees the request (matched by note) and accepts it.
5. The admin sets a 10% commission.
6. The guest pays the demo deposit on the checkout page.
7. The admin marks the queued payout paid with a transfer reference.
8. The owner studio shows the deposit received and the payout paid.

The server for the test gets `DATABASE_URL` empty plus its own `PGLITE_PATH` (`data/e2e-pgdata`),
so it never touches the Neon database or sends real email, payments or error events. Install
the browser once with `npx playwright install chromium`. On failure the test keeps a screenshot
and a trace under `test-results/`.

GitHub Actions (`.github/workflows/ci.yml`) runs `npm test` and `npm run build` in the `checks`
job, and `npm run test:e2e` in the `e2e` job (Playwright Chromium installed there, failure
screenshots and traces uploaded as an artifact), on every pull request and on `main`.

---

## Project structure

```
src/
├── app/
│   ├── actions.ts              # all server actions (auth, bookings, venues, moderation, reviews)
│   ├── page.tsx                # marketing home + search
│   ├── venues/                 # browse + venue detail (availability, booking, reviews)
│   ├── login/ register/ verify-email/  # auth screens and email verification
│   ├── forgot-password/ reset-password/ account/  # password reset and account settings
│   ├── dashboard/              # guest bookings
│   ├── checkout/               # guest deposit checkout page
│   ├── owner/                  # owner studio, add-venue form, edit + block dates
│   ├── admin/                  # moderation, commission settings, payment/payout ledger
│   ├── api/                    # JSON API: venues, availability, bookings, payments
│   ├── layout.tsx globals.css  # shell and design system
├── components/                 # header, footer, venue card, status badge, photo quality meter
└── lib/
    ├── db.ts                   # Postgres schema on start, seed and connection pool
    ├── queries.ts              # read model (venues, bookings, reviews, stats)
    ├── auth.ts                 # sessions, password verification, role guards
    ├── google.ts               # Google OAuth redirect, ID-token checks and account linking
    ├── account.ts              # account sign-in methods and password changes
    ├── login-throttle.ts       # sliding-window sign-in, reset and verification limits
    ├── password-reset.ts       # single-use reset tokens and password reset flow
    ├── email-verification.ts   # single-use verification links and email confirmation
    ├── tokens.ts               # random account tokens and their SHA-256 hash
    ├── urls.ts                 # public base URL for email and provider links
    ├── idempotency.ts          # exactly-once keys for POST /api/bookings
    ├── slots.ts                # Redis slot locks + availability cache (memory fallback)
    ├── geo.ts                  # coordinates, haversine, OpenStreetMap helpers
    ├── notifications.ts        # owner notification outbox + delivery transports
    ├── checkout.ts             # deposit checkout sessions and demo settlement
    ├── payouts.ts              # owner payout ledger, manual settlement and sweep
        ├── ledger.ts                # admin payment and payout ledger with commission split
    ├── recommend.ts             # similar-venue scores and guest recommendations
    ├── semantic.ts              # local text embeddings, concept matching and vibes
    ├── concierge.ts             # event assistant shortlist with live availability
    ├── pricing.ts               # dynamic pricing suggestions for owners
    ├── onboarding.ts            # draft a listing from a rough owner note
    ├── sentiment.ts             # review aspect scores
    ├── trust.ts                 # contact-info filter, cancellation risk, duplicate listing flags
    ├── photo-score.ts           # cover photo quality score (pure)
    ├── settings.ts             # platform settings (flat commission percentage)
    ├── password.ts             # scrypt hashing
    └── format.ts               # INR / date / slot formatting
scripts/                        # expire-holds, notify and payouts CLI jobs
public/venues/                  # venue photography shipped with the demo
data/                           # embedded Postgres data at runtime (git-ignored)
```

### Data model

Postgres tables, created and indexed on start by `applySchema`:

```
users (id, name, email, password_hash, role: renter|owner|admin, whatsapp_phone,
       google_sub — Google account id once linked, session_version — bumped to revoke old cookies,
       email_verified_at — set when the email is confirmed or by Google sign-in)
venues (id, owner_id → users, slug, name, tagline, description, type, city, address,
        capacity, price_per_slot, amenities (JSON text), image, open_weekdays (comma-separated
        weekday numbers, all seven by default), latitude, longitude,
        status: pending|approved|rejected)
bookings (id, venue_id, renter_id, date, slot, guests, total, group_id, note,
          status: pending|confirmed|declined|cancelled|expired, expires_at,
          payment_status: unpaid|authorised|paid|refunded)
payments (id, booking_id UNIQUE, provider, reference UNIQUE, amount, status, paid_at,
          provider_order_id, provider_payment_id — hosted order/session and payment handles)
payouts (id, booking_id UNIQUE, owner_id → users, amount, status: pending|paid|cancelled,
         reference UNIQUE, paid_at, paid_by → users — the admin who settled a manual transfer,
         last_error — reason the last provider transfer failed)
payout_accounts (user_id PK → users, method: bank|upi, holder_name, phone, account_number, ifsc,
                 upi_id, updated_at)
payout_events (id, transfer_id, event, payout_id, outcome, created_at — payout webhook audit)
settings (key PK, value, updated_at — the flat commission in basis points)
payment_events (id, reference, type, duplicate, created_at — webhook delivery audit)
idempotency_keys (key + user_id PK, endpoint, request_hash, status, response)
notifications (id, user_id, kind: booking.requested|account.password_reset|account.email_verification,
               dedupe_key, subject, body, action_url, status: pending|sent|failed, attempts,
               last_error, created_at, sent_at, read_at; UNIQUE(user_id, kind, dedupe_key))
password_resets (id, user_id → users, token_hash UNIQUE, expires_at, used_at, created_at)
email_verifications (id, user_id → users, token_hash UNIQUE, expires_at, used_at, created_at)
data_migrations (name PK, applied_at — one-time data fixes, e.g. email_verified_backfill_v1)
throttle_events (id, identifier, created_at — sliding-window sign-in, reset and verification limits)
venue_blocks (id, venue_id → venues, date, reason, created_at, UNIQUE(venue_id, date))
reviews (id, venue_id, user_id, rating 1–5, comment, UNIQUE(venue_id, user_id))
```

A multi-slot request is one row per slot sharing `group_id`; each row is priced per slot and keeps
its own deposit.

Slots are fixed blocks: **Morning 9:00–13:00**, **Afternoon 14:00–18:00**, **Evening 19:00–23:00**.

---

## Deployment notes

The app is a Next.js server backed by Postgres, so it runs on Vercel with a managed Postgres such
as Neon. `DATABASE_URL` selects Postgres; without it, local runs fall back to embedded PGlite.
SSL is enabled automatically for any non-local host, or append `sslmode=require` to the URL.

### Vercel + Neon

1. **Create the database.** In the Neon console create a project in the region closest to your
   users (for example Mumbai, `ap-south-1`) and copy the connection string from **Connect**. Use
   the pooled connection string for serverless functions; it includes `sslmode=require`. Keep the
   direct (non-pooled) string for the CLI commands below if your Neon plan separates them.
2. **Import the repository into Vercel.** Create a Vercel project from the GitHub repo; the
   Next.js preset is detected automatically (install `npm ci`, build `npm run build`).
3. **Set the environment variables** in Vercel → Project → Settings → Environment Variables:
   - `DATABASE_URL` — the Neon connection string (Production and Preview; use a separate Neon
     branch or database for Preview if you want previews isolated).
   - `SESSION_SECRET` — a long random value; session cookies are `secure` in production.
   - `REDIS_URL` — a Redis URL (Upstash, Redis Cloud) so slot locks and the availability cache
     are shared between serverless invocations; recommended in production.
   - Payment, payout, notification and storage variables from `.env.example` as needed.
   - Leave `SEED_DEMO_DATA` unset (or `false`): `NODE_ENV=production` keeps the demo seed off,
     so the deployed database starts empty.
4. **Deploy.** On the first request the app connects to Neon and runs `applySchema`: all tables,
   indexes (including the `bookings_live_slot` partial unique index) and backfills are created on
   start, so no separate migration step is needed.
5. **Create the first administrator.** Run the CLI against the same database from your machine
   (this writes no demo rows):
   ```bash
   DATABASE_URL='postgresql://…' ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-password' npm run create-admin
   ```
   Running it again for the same email resets that account's password and keeps the admin role.
6. **Schedule the three jobs** with `DATABASE_URL` set: `npm run expire-holds` at least hourly,
   `npm run notify` every few minutes, `npm run payouts` once a day. Run them from a scheduled
   GitHub Actions workflow, a small worker or another scheduler; the web app does not schedule
   them itself.
7. **Finish the live checklist:** set a commission on `/admin` before capturing real deposits
   (the default is 0%); wire a real payment provider (`PAYMENT_PROVIDER`, its keys, and webhook
   URLs pointing at `https://<your-vercel-domain>/api/payments/webhook` and
   `/api/payouts/webhook`); owners publish listings and the admin approves them.

For a non-serverless host the same variables work with `npm run build && npm run start`; the only
database requirement is a reachable `DATABASE_URL`.

### Cover-photo uploads

Uploads go straight to any S3-compatible bucket (AWS S3, Cloudflare R2, Backblaze B2, MinIO) with
a signed `PUT` — nothing is written to the local filesystem, so the app is safe to run on a
read-only `public/`.

| Variable | Required | Notes |
| --- | --- | --- |
| `S3_BUCKET` | to enable uploads | Bucket that holds the photos |
| `S3_ACCESS_KEY_ID` | to enable uploads | Key with `PutObject` on that bucket |
| `S3_SECRET_ACCESS_KEY` | to enable uploads | Matching secret |
| `S3_REGION` | no | Defaults to `ap-south-1` |
| `S3_ENDPOINT` | no | Set for R2/B2/MinIO; uses path-style URLs |
| `S3_PUBLIC_BASE_URL` | no | CDN or custom domain for reading the objects |

Without those variables the app still runs: owners can publish a listing and it falls back to the
bundled gallery photo, and trying to attach a photo explains that storage is not configured instead
of silently dropping it. Uploads are validated as JPEG, PNG or WebP up to 4 MB before signing.

The bucket (or CDN in front of it) must serve objects publicly; the app stores only the resulting
URL in `venues.image`.

Set `SESSION_SECRET` in the environment before running in production. A production server refuses
to sign session cookies without it; the built-in fallback is for local development only.

### Sign in with Google

`/login` and `/register` show a **Continue with Google** button. Google sign-in needs one OAuth
client of your own in Google Cloud; it adds no npm dependency and uses the same session cookie as
password sign-in.

1. In the Google Cloud console open **APIs & Services → Credentials → Create credentials → OAuth
   client ID** and choose **Web application**.
2. Add the authorised redirect URIs: `http://127.0.0.1:3000/api/auth/google/callback` for local
   work and `https://<your-host>/api/auth/google/callback` for the deployed site.
3. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (see `.env.example`). `GOOGLE_REDIRECT_URI`
   overrides the callback URL when it should not come from the request host.

How it works:

- `GET /api/auth/google` stores a random state value in a short-lived httpOnly cookie and redirects
  to Google. `/register?role=owner` carries the owner choice through the flow.
- `GET /api/auth/google/callback` checks the state, swaps the code for an ID token at Google's
  token endpoint, verifies the token's RS256 signature against Google's published keys, and checks
  the issuer, audience, expiry and a verified email address (`src/lib/google.ts`).
- An existing account with the same email is linked to the Google account and keeps its role and
  password. A new account gets the chosen role and no usable password, so only Google can sign in
  to it. Google's account id is stored in `users.google_sub`.
- Without the two variables each button returns to `/login` with “Google sign-in is not set up
  yet.”, so an unconfigured site never sends users to a broken Google screen.
- If Google rotates its signing keys, the callback refetches them once and retries the check.
- If an email is already linked to a different Google account, sign-in is refused instead of
  returning that account.

### Account security

Passwords and sessions

- Passwords are 8 to 128 characters, kept exactly as typed (leading and trailing spaces are
  part of the password). Names are 2 to 80 characters and emails are at most 254 characters,
  stored lowercase. A Google display name is capped at 80 characters.
- `/account` is reachable from the name chip in the header. It shows the role and sign-in
  methods, lets a user **change password** (current password required, and the new one must
  differ), lets a Google-only account **set a first password**, and offers **Sign out
  everywhere**.
- Every session cookie carries the account's `session_version`. A password change, password
  reset or sign out everywhere bumps the version, so all older cookies stop working at once.
  The device that changed the password gets a fresh cookie and stays signed in.
- Sessions last 30 days and are HMAC-signed, httpOnly, `SameSite=Lax`, and `Secure` in
  production.

Sign-in, reset and verification limits

| Action | Limit | Key |
| --- | --- | --- |
| Password sign-in | 5 failures in 15 minutes | account email |
| Password sign-in | 20 failures in 15 minutes | client address |
| Reset link request | 3 requests in 15 minutes | account email |
| Reset link request | 10 requests in one hour | client address |
| Verification link request | 3 requests in 15 minutes | account email |
| Verification link request | 10 requests in one hour | client address |

The client address comes from the first `X-Forwarded-For` entry (or `X-Real-IP`). Events are
stored in `throttle_events` in Postgres, so the limits hold across serverless instances without
Redis. A successful sign-in, password change or password reset clears the account's sign-in
lockout. A blocked sign-in shows “Too many sign-in attempts. Try again in N minutes.” even when
the password is correct.

Email verification

- Password sign-up creates an unverified account with no session. The server stores only the
  SHA-256 hash of a random 32-byte token in `email_verifications` with a 24-hour expiry, cancels
  older unused tokens, and queues an `account.email_verification` notification through the
  outbox. The page then opens `/verify-email?sent=1&email=…`.
- Signing in with the right password before verifying is refused with a message to open the link
  or request a new one.
- `/verify-email?token=…` shows a confirmation form. A valid token marks the email verified once
  and redirects to `/login?verified=1`. Invalid, expired and reused links show the error and a
  resend form instead. Resending always shows the same message, so it does not reveal whether an
  email has an unverified account.
- Google sign-in proves the email address. If an unverified password account has the same email,
  Google takes it over: the account keeps its id, but the unverified password becomes
  `google-oauth`, the role becomes the requested one, the name comes from Google, pending
  verification and reset links are cancelled, sessions are revoked, and the email is marked
  verified. A verified account is linked only when it has no Google account yet, and a different
  `google_sub` is refused. New Google accounts are verified on creation.
- Accounts that existed when this shipped are marked verified once by a `data_migrations` marker
  (`email_verified_backfill_v1`). Password sign-ups after that stay unverified.

Forgotten passwords

1. `/forgot-password` (linked from `/login`) accepts an email address and always shows the same
   message, so it does not reveal which emails have accounts.
2. For a real account it creates a random 32-byte token, stores only its SHA-256 hash in
   `password_resets` with a 30-minute expiry, invalidates older unused tokens, and queues an
   `account.password_reset` notification through the existing outbox. Reset notifications stay
   out of the in-app owner inbox.
3. The link opens `/reset-password?token=…`. A valid token sets the new password once, bumps
   `session_version`, marks the token and any siblings used, and lifts the sign-in lockout.
   Submitting two forms at once cannot use the same token twice.
4. Reset and verification links go by `NOTIFY_WEBHOOK_URL` or Resend email. With only WhatsApp
   configured they are printed by `npm run notify`, like the local console fallback. Locally, run
   `npm run notify` after requesting a reset or sign-up to print the link.

The guest dashboard (`/dashboard`) now requires the guest role, matching the owner and admin
guards.

### Deposits and payment webhooks

The deposit slice is on by default and needs no keys. Accepting a request opens a 25% deposit
(`authorised`) for every slot and nothing is charged yet. The guest pays on
`/checkout/<reference>` — reachable from **My bookings → Pay deposit** or
`POST /api/payments/checkout` with `{ "groupId": "…" }`. Reopening the page or repeating the API
call returns the same reference, so a retried request never opens a second deposit.

- The built-in `demo` provider settles the whole request locally through the same
  `payment.succeeded` handler the webhook route uses, so there is no separate demo-only path.
- `razorpay` is a first-class adapter: checkout creates one Razorpay order for the summed deposit,
  the local checkout page opens Razorpay's checkout for it, and Razorpay's signed webhooks capture
  or refund the deposit. See [Razorpay](#razorpay).
- `stripe` is a second first-class adapter: checkout creates one Stripe Checkout Session for the
  summed deposit, the local checkout page links to Stripe's hosted checkout, and Stripe's signed
  webhooks capture or refund the deposit. See [Stripe](#stripe).
- Any other provider is handed off to `PAYMENT_CHECKOUT_URL`; its signed webhook captures the
  deposit.
- Cancelling a confirmed booking refunds the deposit and cancels the pending payout.
- `PAYMENTS_ENABLED=false` returns to the plain Phase 1 flow; the seeded demo keeps working.

| Variable | Required | Notes |
| --- | --- | --- |
| `PAYMENTS_ENABLED` | no | Set to `false` to disable deposits entirely |
| `PAYMENT_PROVIDER` | no | Defaults to `demo`; a real provider leaves the deposit `authorised` until its webhook lands |
| `PAYMENT_CHECKOUT_URL` | for a real provider | Hosted checkout, with `{reference}` and `{amount}` placeholders; only http(s) links are used |
| `PAYMENT_WEBHOOK_SECRET` | for webhooks | Shared secret for `POST /api/payments/webhook` |
| `RAZORPAY_KEY_ID` | for Razorpay | Razorpay public key id (`rzp_live_…` or `rzp_test_…`) |
| `RAZORPAY_KEY_SECRET` | for Razorpay | Razorpay key secret, used only on the server to create orders |
| `RAZORPAY_WEBHOOK_SECRET` | for Razorpay webhooks | Secret set on the Razorpay webhook, used to check `X-Razorpay-Signature` |
| `STRIPE_SECRET_KEY` | for Stripe | Stripe secret key (`sk_live_…` or `sk_test_…`), used only on the server |
| `STRIPE_WEBHOOK_SECRET` | for Stripe webhooks | Signing secret (`whsec_…`) of the Stripe webhook, used to check `Stripe-Signature` |
| `APP_URL` | no | Public base URL for Stripe's return links, password reset links and email verification links; defaults to the request host |
| `PAYOUT_PROVIDER` | no | `demo` (default, settles locally) or `razorpayx` (sends owner payout transfers) |
| `RAZORPAYX_KEY_ID`, `RAZORPAYX_KEY_SECRET` | for RazorpayX payouts | RazorpayX API keys, used only on the server by `npm run payouts` |
| `RAZORPAYX_ACCOUNT_NUMBER` | for RazorpayX payouts | Platform payout account number that funds the transfers |
| `RAZORPAYX_WEBHOOK_SECRET` | for RazorpayX webhooks | Secret set on the payout webhook, used to check `X-Razorpay-Signature` |

A generic PSP drives the same records by calling `POST /api/payments/webhook` with
`X-Payment-Signature: <hmac-sha256 hex of the raw body>`:

```json
{ "type": "payment.succeeded", "reference": "demo_..." }
```

`payment.succeeded` captures an authorised deposit and `payment.refunded` refunds it. Deliveries are
idempotent — replaying an event returns `{ "received": true, "duplicate": true }` and changes
nothing. Requests without a configured secret return `503`; a bad or missing signature returns
`401`. Every processed delivery, including a replay, is appended to `payment_events` with its
reference, type and duplicate flag, so settlement is auditable.

### Razorpay

Set `PAYMENT_PROVIDER=razorpay` and the three `RAZORPAY_*` variables. The demo provider stays the
default when `PAYMENT_PROVIDER` is unset, so local development needs no keys.

1. **Order.** Opening the deposit checkout (`/checkout/<reference>` or
   `POST /api/payments/checkout`) creates one Razorpay order for the summed deposit, in paise.
   Our reference and booking group id go in the order notes, and the order id is stored on the
group's first payment row. Reopening checkout reuses that order; it never opens a second one.
2. **Checkout.** The local checkout page loads Razorpay's hosted checkout script and opens it
   with the order id and the public key id. The browser never marks the deposit paid; it returns
   to the local page and waits for the webhook.
3. **Webhook.** In the Razorpay dashboard, add `https://<your-host>/api/payments/webhook`,
   subscribe to `payment.captured` and `refund.processed`, and set a webhook secret of 32+
   characters as `RAZORPAY_WEBHOOK_SECRET`.
   - `X-Razorpay-Signature` is checked against the HMAC-SHA256 hex digest of the raw body before
     anything is read. A missing secret returns `503`; a bad signature returns `401`.
   - `payment.captured` (and `order.paid`) settles every deposit row in the booking group. The
     paid amount must equal the summed deposit, the currency must be INR, and the matched
     payment must have been opened with Razorpay. The Razorpay payment id is stored on the rows
     so a refund can find them.
   - `refund.processed` refunds the group's deposit and cancels a pending payout. Any processed
     refund refunds the whole deposit row; partial refunds are not modelled. `refund.created`
     (and `refund.failed`) do not change anything, because a created refund can still fail.
   - Other Razorpay events are acknowledged with `200 { "received": true, "ignored": true }` so
     Razorpay does not retry them.
   - Replays return `{ "received": true, "duplicate": true }` and change nothing. Every handled
     delivery is logged in `payment_events`.

`PAYOUT_PROVIDER` sets how `npm run payouts` settles owner payouts; the default `demo` settles
locally, while `razorpayx` sends transfers (see Owner payouts).

### Stripe

Set `PAYMENT_PROVIDER=stripe`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. The demo provider
stays the default when `PAYMENT_PROVIDER` is unset.

1. **Checkout Session.** Opening the deposit checkout (`/checkout/<reference>` or
   `POST /api/payments/checkout`) creates one Stripe Checkout Session for the summed deposit in
   paise (INR). Our reference and booking group id go in the session and PaymentIntent metadata,
   and the reference is also the `client_reference_id`. The session id is stored as
   `payments.provider_order_id` on the group's first payment row. Reopening checkout reuses an
   open session instead of creating a second one; an expired session is replaced with a new one.
2. **Checkout.** The local checkout page links to Stripe's hosted checkout (`session.url`). The
   browser never marks the deposit paid; Stripe returns to the local page and waits for the
   webhook. `APP_URL` sets the base for the return links (for example
   `https://bookmyvenue.example`); without it the request host is used.
3. **Webhook.** In the Stripe dashboard, add `https://<your-host>/api/payments/webhook`,
   subscribe to `checkout.session.completed` and `charge.refunded`, and set the signing secret as
   `STRIPE_WEBHOOK_SECRET`.
   - `Stripe-Signature` (`t=<timestamp>,v1=<hex>`) is checked against the HMAC-SHA256 of
     `<timestamp>.<raw body>` before anything is read. Signatures older or newer than five minutes
     are rejected. A missing secret returns `503`; a bad signature returns `401`.
   - A paid `checkout.session.completed` (and `checkout.session.async_payment_succeeded`) settles
     every deposit row in the group. The paid amount must equal the summed deposit, the currency
     must be INR, and the matched payment must have been opened with Stripe. The PaymentIntent id
     is stored on the rows so a refund can find them. A session that is not `paid` yet is
     acknowledged and ignored.
   - `charge.refunded` refunds the group's deposit and cancels a pending payout. Partial refunds
     are not modelled: any refund of the charge refunds the whole deposit row.
   - Other Stripe events are acknowledged with `200 { "received": true, "ignored": true }` so
     Stripe does not retry them.
   - Replays return `{ "received": true, "duplicate": true }` and change nothing. Every handled
     delivery is logged in `payment_events`.

`PAYOUT_PROVIDER` sets how `npm run payouts` settles owner payouts; the default `demo` settles
locally, while `razorpayx` sends transfers (see Owner payouts).

### Owner payouts

Capturing a deposit queues one `payouts` row per booking for the venue (booking total minus the
platform commission, `payoutFor` in `src/lib/payments.ts`). The owner studio shows the pending and
paid totals and each confirmed booking's payout state; a refund cancels the row while it is still
pending.

The commission is a single flat percentage set on the admin page (`settings.commission_bps`, 0% by
default). It applies to deposits captured after it is saved; payouts already queued keep the rate
they were cut at. The admin ledger lists every booking with its deposit, commission split and payout
state, and its **Mark paid** button records a manual bank/UPI transfer with an optional reference
(the `payouts.paid_by` column keeps the administrator's id). Marking twice is a no-op.

Owners save bank or UPI payout details in the owner studio (**Payout details**). Details are
validated on the server: holder name, phone with country code, bank account number (9–18 digits)
and IFSC, or a UPI ID. One account is stored per owner in `payout_accounts`.

```bash
npm run payouts    # send or settle payouts whose booking date has passed
```

| Variable | Required | Notes |
| --- | --- | --- |
| `PAYOUT_PROVIDER` | no | `demo` (default, settles locally) or `razorpayx` |
| `RAZORPAYX_KEY_ID` | for RazorpayX | RazorpayX API key id, used only on the server |
| `RAZORPAYX_KEY_SECRET` | for RazorpayX | RazorpayX API key secret |
| `RAZORPAYX_ACCOUNT_NUMBER` | for RazorpayX | Platform payout account that funds the transfers |
| `RAZORPAYX_WEBHOOK_SECRET` | for RazorpayX webhooks | Signing secret of the webhook pointing at `/api/payouts/webhook` |

- With `demo`, the sweep marks each due payout `paid` with a local `demo_payout_…` reference.
- With `razorpayx`, each due payout is created through RazorpayX's Payouts API
  (`POST https://api.razorpay.com/v1/payouts`, HTTP Basic auth) for the payout amount in paise,
  using the owner's saved bank account (IMPS) or UPI VPA. The request carries
  `reference_id: bmv-payout-<payout id>`, and the returned transfer id (`pout_…`) is stored in
  `payouts.reference`. The row becomes `paid`, which the owner studio and admin ledger both read.
  A paid row is never picked again, so a retry cannot pay twice.
- A failed call (non-2xx, network error or a missing saved account) keeps the row `pending` and
  records the reason in `payouts.last_error`; the admin ledger shows it. The next run retries.
- Missing RazorpayX settings stop `npm run payouts` with a clear error before any provider call.
- **Status webhooks.** In the RazorpayX dashboard, add
  `https://<your-host>/api/payouts/webhook`, subscribe to `payout.processed`, `payout.failed`,
  `payout.reversed` and `payout.rejected`, and set the signing secret as
  `RAZORPAYX_WEBHOOK_SECRET`. `X-Razorpay-Signature` is checked against the HMAC-SHA256 of the
  raw body before anything is read: a missing secret returns `503`, a bad signature `401`.
  - `payout.processed` keeps (or marks) the payout `paid` with the transfer id.
  - `payout.failed`, `payout.reversed` and `payout.rejected` reopen a paid payout to `pending`
    with the reason in `payouts.last_error`, so the next `npm run payouts` retries. When the
    guest deposit was already refunded (or the booking is cancelled, declined or expired), the
    payout is `cancelled` with the reason recorded instead: the refund is kept and the owner
    is not paid again for a refunded booking.
  - Intermediate events and events for a transfer replaced by a retry are acknowledged and
    ignored, so a late failure cannot reopen a newer transfer. Every handled payout delivery
    is appended to `payout_events` with its outcome.
- Manual **Mark paid** on `/admin` stays available for bank/UPI transfers sent outside the
  sweep.

### Redis slot locks

Set `REDIS_URL` to use Redis for slot locks (`SET NX PX`, 10-second TTL, compare-and-delete release)
and the 15-second availability cache. Without it the app falls back to an in-process client: correct
for one process, not for multiple replicas. The Postgres partial unique index remains the final guard
against double booking either way.

| Variable | Required | Notes |
| --- | --- | --- |
| `REDIS_URL` | no | Enables Redis locks/cache; otherwise in-process |
| `REDIS_PREFIX` | no | Key namespace, defaults to `bmv` |

### Notifications

Every booking request writes one row to the `notifications` outbox in the same transaction
as the hold, so an owner never misses a request because a delivery attempt failed later.
The owner studio shows the newest rows with an unread count and a **Mark all as read**
action; the row itself stays `pending` until something delivers it. The same panel holds
the owner's WhatsApp number for alerts, saved with server-side validation.

Delivery is a transport, not a hard dependency. The channel is picked in this order:

1. With `NOTIFY_WEBHOOK_URL` set, each pending row is POSTed as JSON (subject, text, recipient,
   deep link) to any endpoint that accepts it — an email relay, Slack, Zapier, or your own
   service.
2. With `RESEND_API_KEY` and `NOTIFY_EMAIL_FROM` set, each pending row is sent as a plain-text
   email through [Resend](https://resend.com)'s HTTP API. `NOTIFY_EMAIL_FROM` must be an
   address on a domain verified in the Resend dashboard. `RESEND_API_KEY` without
   `NOTIFY_EMAIL_FROM` stops `npm run notify` with a clear error instead of parking rows.
3. With `WHATSAPP_TOKEN` and `WHATSAPP_PHONE_ID` set, each pending row is sent as a WhatsApp
   template message through Meta's WhatsApp Cloud API. The template must be approved in the
   WhatsApp Manager and named `booking_request`, with two body parameters: the subject and
   the body. The owner saves their number with country code in the owner studio. The
   recipient needs the number on file; without one the row stays pending with a clear error.
   `WHATSAPP_TOKEN` without `WHATSAPP_PHONE_ID` stops `npm run notify` with a clear error.
   The number is stored on `users.whatsapp_phone`.
4. Without any of them, `npm run notify` prints the message to stdout so local runs stay
   inspectable.

| Variable | Required | Notes |
| --- | --- | --- |
| `NOTIFY_WEBHOOK_URL` | no | HTTP endpoint that receives one JSON body per notification |
| `RESEND_API_KEY` | for email | Resend API key (`re_…`), used only on the server |
| `NOTIFY_EMAIL_FROM` | for email | Verified sender, e.g. `BookMyVenue <notify@your-domain.com>` |
| `WHATSAPP_TOKEN` | for WhatsApp | WhatsApp Cloud API access token, used only on the server |
| `WHATSAPP_PHONE_ID` | for WhatsApp | Phone number id of the sending WhatsApp business number |

```bash
npm run notify     # drain the outbox once; run it from cron or a timer
```

```json
{ "event": "booking.requested", "to": "owner@bookmyvenue.com",
  "subject": "New request for The Amber Banquet", "text": "Riya Nair asked for …",
  "url": "/owner" }
```

A failed delivery keeps the row queued and records `last_error`; after five attempts it is
parked as `failed` instead of retrying forever. Requests that were pending before the outbox
shipped are backfilled once on boot.

### Listing edits and calendar blocks

Owners edit their own listings at `/owner/venues/<id>/edit` (the **Edit** button on each card
in the owner studio). The form changes the details, amenities, price and cover photo; the slug
never changes, so shared links keep working, and an approved listing stays approved. Only the
owning owner can open the page or submit the action; another owner gets a 404.

The form also sets **Open days**, the weekdays the venue takes bookings (all seven by default).
A date that falls on a closed weekday is rejected by `validateBookingRequest`,
`validateSlotBooking`, `createBookingRequest` and `createBookingGroup` with a clear message;
`POST /api/bookings` returns `422`. The venue page lists only open days in its upcoming grid and
names the closed weekdays, and `GET /api/venues/<slug>/availability` sets `closed: true` and
`available: false` for every slot on a closed weekday.

The same page holds **Block dates**. A block is a whole date stored in `venue_blocks`, apart
from bookings, so the live-slot unique index is not touched. A blocked date shows as
**Blocked** in the venue's upcoming grid, `available: false` with `blocked: true` in
`GET /api/venues/<slug>/availability`, and any new request for it is rejected with a clear
message (server action and `POST /api/bookings`, which returns `422`). Removing the block
frees the date again. Requests already held keep their slots until the owner declines or the
guest cancels.

A guest can also request a **full day** (the `full-day` pseudo-slot in a form or API call). It
expands to all three slots in one group, priced as three slots, so a single-slot hold anywhere
that day clashes and the whole group rolls back.

### Maps and location

Venue coordinates are stored on the listing and drive the OpenStreetMap embed, the `near` distance
sort and `distance_km` in `/api/venues`. New listings are geocoded through Nominatim with a city
fallback; `GEOCODING_ENABLED=false` skips the network call. No key is required.

---

## Design notes

Short reasons behind choices interviewers often ask about.

- **One rules layer.** `src/lib/rules.ts` holds booking, pricing and validation rules. Server
actions, API routes and tests import the same functions, so a rule cannot drift between the UI and
the API.
- **Double-booking protection in depth.** A partial unique index (`bookings_live_slot`) makes two
live requests for the same venue, date and slot impossible. Redis locks (in-memory locally) guard
the racy path, and the booking API accepts an `Idempotency-Key` so a retry returns the original
`201` instead of a second booking.
- **Schema on start, no ORM.** The schema, indexes and backfills run from code when the database
opens. This keeps local setup at zero and keeps Postgres (Neon) and embedded PGlite on the same SQL.
- **Money states are explicit.** A deposit moves through `open`, `paid`, `refunded` and `failed`,
and each move comes from a signed webhook or an idempotent action. Replayed events change nothing.
- **Keys turn features on, never break the app.** Each integration (Resend email, Upstash Redis,
S3/R2 storage, Razorpay/Stripe payments, Google sign-in, AI) has a keyless fallback. The notify
cron refuses to mark notifications sent when no real transport is set.
- **Logs and health.** Unexpected API errors are logged as one JSON line (`src/lib/log.ts`) with
credential-like fields redacted. `/api/health` checks the database and reports which integrations
are on, by name only.
- **Error tracking is optional.** Set `SENTRY_DSN` and logged errors are also sent as Sentry
envelope events with no SDK. Without it, errors stay in the server log.

---

## Roadmap

**Phase 1 — MVP (this repo, shipped)**

- [x] Accounts and roles (guest, owner, moderator)
- [x] Venue listings with moderation
- [x] Search and filters
- [x] Slot-based availability and double-booking protection
- [x] Booking request → owner accept/decline
- [x] Reviews and ratings
- [x] Owner and moderator dashboards
- [x] Deposits on confirmed bookings, refunded on cancellation
- [x] Cover-photo uploads to S3-compatible object storage
- [x] Deposit collection, refunds and signed, idempotent payment webhooks
- [x] Guest deposit checkout with a hosted provider link and a demo settlement path
- [x] Owner payout ledger with a settlement sweep and a webhook delivery audit
- [x] Configurable flat commission and an admin payment/payout ledger with manual payout settlement
- [x] Multi-slot booking requests grouped per request
- [x] JSON booking API with idempotency keys
- [x] Redis slot locks and availability cache (in-memory fallback)
- [x] Venue coordinates, maps and distance search
- [x] Rule tests (`npm test`) and CI on every pull request
- [x] Owner notifications for booking requests: inbox + webhook delivery outbox
- [x] Razorpay adapter: order creation, signed webhook (captured and refunded), demo fallback
- [x] Email delivery through Resend for the notification outbox, with the webhook and console
  fallbacks
- [x] WhatsApp template delivery through Meta's WhatsApp Cloud API for the notification outbox,
  with the webhook, Resend and console fallbacks
- [x] Stripe adapter: hosted Checkout Session, signed webhook (capture and refund), demo fallback
- [x] Owner venue editing and calendar blocks, rejecting bookings on blocked dates
- [x] Recurring open weekdays and full-day holds (all three slots as one group)
- [x] Owner payout transfers through RazorpayX payouts with saved bank/UPI payout details
- [x] Postgres database layer with migrations on start, plus the Vercel + Neon deployment path
- [x] Semantic search over listing text and reviews, vibe filters and the event assistant
- [x] Dynamic pricing guidance, listing drafts from a rough note and cover photo scoring
- [x] Review aspect scores, cancellation risk and duplicate/contact flags
- [x] Deterministic guest recommendations with a collaborative signal
- [x] Health check endpoint and one-line JSON error logs on API routes

---

## Contributing

Phase 1 accepts contributions in any stack, as long as the result is a solid product.

1. Pick or open an issue describing the change.
2. Create a feature branch from `main` — `feat/short-name`, `fix/short-name`,
   `docs/short-name`.
3. Keep the change reviewable and self-contained; run `npm run build` (or your stack's
   equivalent) before opening the PR.
4. Open a PR against `main` with what changed, why, and how you verified it. Do not push to
   `main` directly.
5. A moderator reviews and merges.

Conventions used by the MVP: server-side authorization for every mutation, British/Indian English
copy, INR pricing, and no dead UI — if a button exists, it works.
