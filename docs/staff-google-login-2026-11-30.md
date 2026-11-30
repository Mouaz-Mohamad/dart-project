# Dart Eye Google sign-in

Release preparation: approved for upload on 30 November 2026. Deployment status is verified separately after publishing.

## Behavior and files

- `Eye/Dart Eye.html` and `Eye/dart-admin-auth.js`: Continue with Google, pending/error/retry states, safe return messages, and existing email-code fallback.
- `backend/src/modules/identity/staff-google-auth.service.ts`: Google authorization-code flow with PKCE, hashed one-time state in PostgreSQL, browser-bound HttpOnly cookie, strict verified-email requirement, bounded provider calls and fixed return URL.
- `backend/src/modules/identity/identity.service.ts`: both verified email methods share account activation and permission assignment. Existing active Staff or a valid pending Owner/Staff invitation is required. Disabled, unknown, revoked and expired access is denied. Customer identities never grant Staff access.
- `backend/src/modules/identity/staff-onboarding.routes.ts`: isolated Staff session cookies and sanitized redirects; no customer session replacement.
- `backend/src/app.ts` and `backend/src/application.ts`: service wiring using the existing server-side Google configuration.
- `backend/src/security/sensitive-url.ts` and `backend/src/config/logger.ts`: redact OAuth code/state and redirect Location headers from application logs.
- `backend/migrations/0102_staff_google_login.sql`: new one-time OAuth request table, expiry index, RLS, restricted runtime grants. Existing production migrations remain unchanged. Expired requests are pruned when starting sign-in.
- `backend/tests/staff-google-auth.test.ts`, `backend/tests/staff-google-ui.test.ts`, existing identity route and frontend auth contracts: security and compatibility coverage.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/v1/admin/auth/google/config` | Return availability only; no secrets |
| GET | `/api/v1/admin/auth/google/start` | Create browser-bound request and redirect to Google |
| GET | `/api/v1/auth/social/google/callback` | Route prefixed Staff state to verified Staff access, issue isolated Staff cookies; ordinary customer states pass through |
| GET | `/api/v1/admin/auth/google/callback` | Compatibility callback alias |

Retired Supabase token-exchange, Staff password and TOTP setup routes remain unavailable.

## Activation requirements for a future release

1. Apply migration `0102_staff_google_login.sql` through the normal explicit migration process before releasing the API.
2. Confirm existing `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `API_PUBLIC_ORIGIN` and `CUSTOMER_APP_ORIGIN` on the server. No new library or OAuth secret is required if the existing web application client can be reused.
3. Reuse the existing registered `${API_PUBLIC_ORIGIN}/api/v1/auth/social/google/callback` URI. Staff state uses a `staff.` prefix and a separate PostgreSQL table. No new Google redirect URI or permission is needed.
4. After an authorized release, open Dart Eye, choose an allowed Google email and confirm entry with existing permissions, without an email OTP.
5. Try a different, unapproved email and a disabled Staff email: both must be refused. Check email-code fallback separately.

Google provider exchange calls were mocked in tests. Production Google client configuration exists. A read-only authorization check confirmed the existing customer callback is accepted by Google and the new standalone Staff callback is not registered; the release therefore reuses the registered customer callback. A live Google-account sign-in was not performed. Production migration 0102 was applied transactionally and its RLS was verified before publishing. Browser screenshot verification was unavailable: installed Chromium lacked its executable, and downloading the Playwright browser was denied (403). UI behavior is covered by automated JavaScript runtime tests; rendered mobile/desktop layout still needs review.

## Quality review

Validation completed:

- `npm run check:source` and `npm run test:frontend`: 71 frontend static checks passed.
- `cd backend && npm run check`: 152 suites passed, 8 skipped; 1076 tests passed, 68 skipped. Database-URL-dependent suites were not claimed as executed.
- After the final additional scenarios: `npx vitest run tests/staff-google-auth.test.ts tests/identity.routes.test.ts tests/social-auth-and-draw.contract.test.ts`: 43 tests passed.
- `npx vitest run tests/staff-google-ui.test.ts`: 8 UI runtime tests passed.
- Backend `npm run typecheck`, `npm run lint` and `npm run build` passed; `git diff --check` and dashboard auth JavaScript syntax passed.

| Area | Result |
| --- | --- |
| 1. Empty/loading/error states | Covered by availability, pending button, safe errors and retry tests |
| 2. Server authority | Staff allowlist and permissions are evaluated by the existing server identity service |
| 3. Concurrency | Atomic request consumption; advisory lock and row locks protect Staff activation |
| 4. Validation/authorization | Bounded inputs, browser-bound state, strict verified Google email, existing Staff grants only |
| 5. Idempotency | Replay rejected; repeated login reuses the existing account |
| 6. Audit | Successful login/activation writes method and hashed email through the existing audit trail |
| 7. Cost/external services | No WhatsApp or email sent by Google login; no new paid provider/library |
| 8. Regression safety | Email login, customer session isolation, retired routes and existing permissions covered |
| 9. Tests | Isolated PostgreSQL integration, HTTP routes, mocked provider failures and UI runtime scenarios |
| 10. Secrets | Server-only credentials; no provider tokens persisted; cookies and OAuth URLs redacted |
