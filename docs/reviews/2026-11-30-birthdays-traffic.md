# Birthday widget and traffic restart — 30 November 2026

The Brand birthday widget defaults to the closest calendar date including today,
with a Today filter, customer count and days remaining. Queued customers stay
visible. Upcoming dates are a display feature; the existing server messaging
window, permissions and deduplication remain authoritative. No messages are sent
as part of validation.

Traffic reports start at 2026-11-30 00:00 Africa/Cairo (2026-11-29 22:00 UTC).
Earlier events and visitor numbers remain stored. All traffic report event and
order queries share the new boundary; Finance and historical orders are untouched.

Browser UUIDs remain independent of authentication. Same-origin tabs share a
30-minute activity-based visit identifier; successful visit acknowledgements skip
redundant navigation POSTs. Login explicitly re-identifies even an acknowledged
visit. Migration 0101 stores the latest known customer on the browser mapping,
backfills anonymous history and attributes subsequent signed-out events without
granting authentication or cart access. A different account changes future browser
attribution without overwriting history already assigned to another account.
Cookies being cleared or using another browser still creates an anonymous identity
until the customer signs in there.

The existing Brand traffic script now composes birthday display and traffic UI,
with small core delegates. This adds no request and keeps Home/core size limits.

## Files and API

- `src/dashboard/core/birthdays.js`: calendar selection, count and message state.
- `src/dashboard/core/birthday-loader.js`, `src/runtime-layout.json`,
  `src/dashboard/traffic-analytics.js`: Brand-only loading and composed delivery.
- `Eye/Dart Eye.html`, `Eye/dart.css`: filter, responsive header and message state.
- `src/storefront/platform/analytics-identity.js`, `customer-state.js`: shared visit
  identity, request deduplication and login identification.
- `backend/migrations/0101_traffic_browser_customer_identity.sql`: durable mapping,
  existing writer compatibility, backfill and audit record.
- `backend/src/modules/analytics/traffic-analytics.service.ts`: report start date.
- Existing `/api/v1/analytics/events`, `/api/v1/admin/analytics/traffic` and
  `/api/v1/admin/messaging/birthdays` are reused; no new endpoint.
- Generated `Eye/dart.js`, `Eye/dart-traffic-analytics.js`, `Js/dart-platform.js`
  and both platform minified variants are rebuilt together.

## Verification

- Backend suite: 150 files passed, 1051 tests passed; 8 files / 68 tests skipped
  because their external/local integration prerequisites were not configured.
- Focused final birthday and traffic suites: 27 tests passed.
- Frontend release checks: all 71 static checks passed, including storage,
  security boundaries, source ownership and performance budgets.
- Backend lint, typecheck and production TypeScript compilation passed.
- Migration 0101 was tested on embedded PostgreSQL and a temporary clone of the
  production schema/data. The clone preserved 1937 visitor mappings; all 16 known
  browser mappings were retained and no anonymous known-browser history remained.
- Synthetic login/logout/duplicate-event probe on the clone uses a savepoint and
  rolls back all fixture rows.
- Chromium fixture coverage for 370/480/767/768/1280 widths is included in the
  maintained CI browser inventory. Local Chromium is missing its binary and its
  download is blocked; this check must pass in GitHub CI before release promotion.

## Quality review

| Area | Result | Evidence |
| --- | --- | --- |
| States | Pass | Today empty state, missing birthdays, queued status; existing traffic loading/error states retained. |
| Server authority | Pass | Identity mapping and event uniqueness remain in PostgreSQL; messaging eligibility remains server-enforced. |
| Concurrency | Pass | Mapping row lock, unique event key, existing browser Web Locks and shared visit cookie. |
| Validation / authorization | Pass | Existing validated/permission-gated routes and server-derived account identity unchanged. |
| Idempotency | Pass | Duplicate login event links identity without adding a visit; successful navigation events are suppressed. |
| Audit | Pass | Migration records traffic restart date/timezone and history preservation. |
| Costs / external services | Pass | No provider calls or messages in tests; navigation POST count reduced, no new polling. |
| Regression | Pass | Finance untouched; shared-device authenticated history preserved; all static/backend checks above. |
| Tests | Pass / CI pending | Birthday dates/counts, invalid/leap dates, Cairo boundary, guest/account/logout, shared tabs, reset and preserved history; Chromium runs in CI. |
| Secrets | Pass | No credentials or account data committed or exposed to the browser. |

## Release-check correction

The full post-composition backend run exposed one existing retry regression that
still extracted the birthday handler from the old core bundle. It now extracts
from the composed Brand script and retains all double-click, failure and retry
assertions. The CSS equivalence suite excludes only the intentionally changed
birthday card, whose actual controls and five-width behavior have dedicated
Chromium coverage; all other Brand surfaces remain in the comparison.

## Manual acceptance

1. Open Brand; compare Nearest and Today, including an empty Today and a future
   nearest date. Queued recipients must remain in the count and cannot be resent.
2. Use synthetic customers to check Cairo midnight/New Year/Feb 29 and send guards.
3. Visit storefront, navigate/reload/open another tab, then return after 31 minutes:
   one visitor identity, with a new visit only after the idle timeout.
4. Log in: old guest history shows the customer name. Log out and return later:
   analytics keeps that name while customer pages still require authentication.
5. Filter traffic before Nov 30: zero/empty. Include Nov 30: only the fresh period.
   Compare historical orders and Finance to confirm they were not reset.
