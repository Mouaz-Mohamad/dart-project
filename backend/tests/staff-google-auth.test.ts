import { createHash } from "node:crypto";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { embeddedStore } from "./embedded-store.js";
import { IdentityService } from "../src/modules/identity/identity.service.js";
import { StaffGoogleAuthService } from "../src/modules/identity/staff-google-auth.service.js";
import { createStaffOnboardingRouter } from "../src/modules/identity/staff-onboarding.routes.js";
import { createSocialAuthRouter } from "../src/modules/identity/social-auth.routes.js";
import type { SocialAuthService } from "../src/modules/identity/social-auth.service.js";
import type { IssuedSession } from "../src/modules/identity/identity.types.js";
import { decryptSecret, randomToken } from "../src/security/crypto.js";
import { scrubSensitiveUrl } from "../src/security/sensitive-url.js";
import { loadSocialAuthConfig } from "../src/modules/identity/social-auth.service.js";

const config = {
  authPepper: "staff-google-test-pepper-at-least-32-characters",
  sessionTtlDays: 30, emailOtpTtlMinutes: 10, mfaEncryptionKey: Buffer.alloc(32, 8),
};
const socialConfig = loadSocialAuthConfig({
  GOOGLE_OAUTH_CLIENT_ID: "test-client", GOOGLE_OAUTH_CLIENT_SECRET: "test-secret",
}, { port: 4000, corsOrigins: ["http://localhost:4173"], authPepper: config.authPepper });
const metadata = { requestId: "staff-google-test" };
let store: Awaited<ReturnType<typeof embeddedStore>>;
let identity: IdentityService;
let google: StaffGoogleAuthService;
let owner: IssuedSession;
let employee: IssuedSession;

function provider(email: string, verified: unknown = true) {
  return vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "synthetic-access-token" })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ sub: "synthetic-subject", email, email_verified: verified })));
}

async function begin() {
  const browser = randomToken();
  const url = new URL(await google.start(browser));
  return { browser, state: url.searchParams.get("state")!, url };
}

async function signIn(email: string) {
  const started = await begin();
  provider(email);
  return google.complete(started.state, started.browser, "synthetic-code", metadata);
}

describe("Staff Google sign-in with isolated PostgreSQL", () => {
  beforeAll(async () => {
    store = await embeddedStore(true);
    identity = new IdentityService(store.pool, config);
    google = new StaffGoogleAuthService(store.pool, identity, socialConfig);
  }, 60_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => { await store?.db.close(); });

  it("enables only complete server configuration and fixes the return URL", () => {
    const disabled = new StaffGoogleAuthService(store.pool, identity, {
      ...socialConfig, googleClientSecret: null,
    });
    expect(disabled.enabled()).toBe(false);
    expect(google.enabled()).toBe(true);
    expect(google.dashboardUrl()).toBe("http://localhost:4173/Eye/Dart%20Eye.html");
  });

  it("binds OAuth to a browser, uses PKCE and consumes each callback once", async () => {
    const { browser, state, url } = await begin();
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("prompt")).toBe("select_account");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:4000/api/v1/auth/social/google/callback");
    const fetch = vi.spyOn(globalThis, "fetch");
    await expect(google.complete(state, randomToken(), "code", metadata))
      .rejects.toMatchObject({ code: "STAFF_GOOGLE_STATE_INVALID" });
    expect(fetch).not.toHaveBeenCalled();
    await expect(google.complete(state, browser, "", metadata))
      .rejects.toMatchObject({ code: "STAFF_GOOGLE_CANCELLED" });
    await expect(google.complete(state, browser, "code", metadata))
      .rejects.toMatchObject({ code: "STAFF_GOOGLE_STATE_INVALID" });
  });

  it("rejects expired state before contacting Google", async () => {
    const { browser, state } = await begin();
    await store.pool.query("UPDATE staff_google_login_challenges SET expires_at=now()-interval '1 minute'");
    const fetch = vi.spyOn(globalThis, "fetch");
    await expect(google.complete(state, browser, "code", metadata))
      .rejects.toMatchObject({ code: "STAFF_GOOGLE_STATE_INVALID" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([false, undefined, "true"])("requires explicit verified email (%s)", async (verified) => {
    const { browser, state } = await begin();
    provider("midomoaaz3@gmail.com", verified === undefined ? null : verified);
    await expect(google.complete(state, browser, "code", metadata))
      .rejects.toMatchObject({ code: "STAFF_GOOGLE_EMAIL_UNVERIFIED" });
  });

  it("fails safely when Google is unavailable or omits its access token", async () => {
    let started = await begin();
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("offline"));
    await expect(google.complete(started.state, started.browser, "code", metadata))
      .rejects.toMatchObject({ code: "STAFF_GOOGLE_UNAVAILABLE" });
    vi.restoreAllMocks();
    started = await begin();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}"));
    await expect(google.complete(started.state, started.browser, "code", metadata))
      .rejects.toMatchObject({ code: "STAFF_GOOGLE_UNAVAILABLE" });
  });

  it("rejects unknown emails without creating a Staff account or sending email", async () => {
    await expect(signIn("stranger@example.com")).rejects.toMatchObject({ code: "DASHBOARD_ACCESS_DENIED" });
    const result = await store.pool.query("SELECT id FROM users WHERE email_normalized='stranger@example.com'");
    expect(result.rows).toHaveLength(0);
  });

  it("does not promote a customer account with a verified Google email to Staff", async () => {
    await identity.registerCustomer({
      name: "Test Customer", email: "customer-only@example.com", phone1: "01012345678",
      birthday: "2000-01-01",
    }, metadata);
    await expect(signIn("customer-only@example.com")).rejects.toMatchObject({ code: "DASHBOARD_ACCESS_DENIED" });
    const staff = await store.pool.query("SELECT id FROM users WHERE account_type='staff' AND email_normalized='customer-only@example.com'");
    expect(staff.rows).toHaveLength(0);
  });

  it("allows only one of two simultaneous callbacks to consume a request", async () => {
    const { browser, state } = await begin();
    const results = await Promise.allSettled([
      google.complete(state, browser, "", metadata),
      google.complete(state, browser, "", metadata),
    ]);
    expect(results.map(result => result.status === "rejected" ? result.reason.code : "unexpected-success").sort())
      .toEqual(["STAFF_GOOGLE_CANCELLED", "STAFF_GOOGLE_STATE_INVALID"]);
  });

  it("activates the invited Owner directly and uses the correct PKCE verifier", async () => {
    const { browser, state, url } = await begin();
    const fetch = provider("MIDOMOAAZ3@gmail.com");
    owner = await google.complete(state, browser, "code", metadata);
    expect(owner.account.accountType).toBe("staff");
    expect(owner.account.permissions).toContain("staff.manage");
    const parameters = fetch.mock.calls[0]![1]!.body as URLSearchParams;
    expect(createHash("sha256").update(parameters.get("code_verifier")!).digest("base64url"))
      .toBe(url.searchParams.get("code_challenge"));
    const outbox = await store.pool.query("SELECT id FROM outbox_events WHERE event_type='STAFF_EMAIL_ACCESS_CODE_REQUESTED'");
    expect(outbox.rows).toHaveLength(0);
  });

  it("activates allowed Staff with only their assigned permissions; repeat login reuses the account", async () => {
    await identity.createStaffEmailAccess(owner.account, {
      email: "google-employee@example.com", role: "staff", permissionKeys: ["orders.read"],
    }, metadata);
    employee = await signIn("google-employee@example.com");
    expect(employee.account.permissions).toContain("orders.read");
    expect(employee.account.permissions).not.toContain("staff.manage");
    vi.restoreAllMocks();
    const repeat = await signIn("google-employee@example.com");
    expect(repeat.account.userId).toBe(employee.account.userId);
    const logs = await store.pool.query("SELECT action,metadata FROM audit_logs WHERE action='STAFF_GOOGLE_LOGIN_VERIFIED'");
    expect(logs.rows).toContainEqual(expect.objectContaining({ metadata: expect.objectContaining({ method: "google" }) }));
  });

  it("blocks disabled, revoked and expired access", async () => {
    await identity.setStaffAccessStatus(owner.account, employee.account.userId, false, "test", metadata);
    await expect(signIn("google-employee@example.com")).rejects.toMatchObject({ code: "DASHBOARD_ACCESS_DENIED" });
    for (const status of ["revoked", "expired"]) {
      const email = `${status}@example.com`;
      await identity.createStaffEmailAccess(owner.account, { email, role: "staff", permissionKeys: [] }, metadata);
      if (status === "revoked") await store.pool.query("UPDATE staff_invitations SET status='revoked' WHERE email_normalized=$1", [email]);
      else await store.pool.query("UPDATE staff_invitations SET expires_at=now()-interval '1 minute' WHERE email_normalized=$1", [email]);
      vi.restoreAllMocks();
      await expect(signIn(email)).rejects.toMatchObject({ code: "DASHBOARD_ACCESS_DENIED" });
    }
  });

  it("keeps email-code access working through the shared activation logic", async () => {
    const start = await identity.startStaffEmailAccess("midomoaaz3@gmail.com", metadata);
    const outbox = await store.pool.query("SELECT payload FROM outbox_events WHERE deduplication_key=$1", [`staff-email-access-code:${start.challengeId}`]);
    const otp = decryptSecret(Buffer.from(outbox.rows[0]!.payload.encryptedParameters.otp, "base64"), config.mfaEncryptionKey);
    const result = await identity.verifyStaffEmailAccess(start.challengeId, otp, metadata);
    expect(result.account.userId).toBe(owner.account.userId);
    await expect(identity.verifyStaffEmailAccess(start.challengeId, otp, metadata))
      .rejects.toMatchObject({ code: "STAFF_EMAIL_CODE_INVALID" });
  });

  it("issues only Staff HttpOnly session cookies and redirects errors safely", async () => {
    const app = express();
    app.use(cookieParser());
    app.use("/api/v1", createStaffOnboardingRouter(identity, {
      nodeEnv: "test", sessionCookieName: "dart_session", sessionCookieSameSite: "lax",
    }, undefined, undefined, google));
    const started = await request(app).get("/api/v1/admin/auth/google/start");
    expect(started.status).toBe(303);
    const cookie = started.headers["set-cookie"]![0]!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    const state = new URL(started.headers.location!).searchParams.get("state")!;
    provider("midomoaaz3@gmail.com");
    const completed = await request(app).get("/api/v1/auth/social/google/callback")
      .query({ state, code: "code" }).set("Cookie", cookie.split(";")[0]!);
    expect(completed.status).toBe(303);
    expect(completed.headers.location).toBe(google.dashboardUrl());
    const cookies = completed.headers["set-cookie"] as unknown as string[];
    expect(cookies.some(value => value.startsWith("dart_session_staff=") && value.includes("HttpOnly"))).toBe(true);
    expect(cookies.some(value => value.startsWith("dart_session="))).toBe(false);
    const invalid = await request(app).get("/api/v1/admin/auth/google/callback?state=invalid&code=code");
    expect(invalid.headers.location).toBe(google.dashboardUrl("expired"));

    vi.restoreAllMocks();
    const deniedStart = await request(app).get("/api/v1/admin/auth/google/start");
    const deniedState = new URL(deniedStart.headers.location!).searchParams.get("state")!;
    provider("not-allowed@example.com");
    const denied = await request(app).get("/api/v1/auth/social/google/callback")
      .query({ state: deniedState, code: "code" })
      .set("Cookie", deniedStart.headers["set-cookie"]![0]!.split(";")[0]!);
    expect(denied.headers.location).toBe(google.dashboardUrl("denied"));
    expect((denied.headers["set-cookie"] as unknown as string[]).some(value => value.startsWith("dart_session_staff="))).toBe(false);
  });

  it("scrubs OAuth secrets from logged request URLs", () => {
    expect(scrubSensitiveUrl("/callback?state=private-state&code=private-code&error=access_denied"))
      .toBe("/callback?state=[REDACTED]&code=[REDACTED]&error=access_denied");
  });

  it("passes ordinary Google customer callbacks and cancellation to the customer router", async () => {
    const app = express();
    app.use(cookieParser());
    const routeConfig = { nodeEnv: "test", sessionCookieName: "dart_session", sessionCookieSameSite: "lax" } as const;
    const customer = {
      completeProviderCallback: vi.fn().mockResolvedValue("http://localhost:4173/profile.html"),
      cancelProviderCallback: vi.fn().mockResolvedValue("http://localhost:4173/login.html"),
    } as unknown as SocialAuthService;
    app.use("/api/v1", createStaffOnboardingRouter(identity, routeConfig, undefined, undefined, google));
    app.use("/api/v1", createSocialAuthRouter(customer, identity, routeConfig));
    const ordinary = await request(app).get("/api/v1/auth/social/google/callback?state=customer-state&code=code");
    expect(ordinary.headers.location).toBe("http://localhost:4173/profile.html");
    expect(customer.completeProviderCallback).toHaveBeenCalledWith("google", "code", "customer-state");
    expect(ordinary.headers["set-cookie"]).toBeUndefined();
    const cancelled = await request(app).get("/api/v1/auth/social/google/callback?state=customer-state&error=access_denied");
    expect(cancelled.headers.location).toBe("http://localhost:4173/login.html");
    expect(customer.cancelProviderCallback).toHaveBeenCalledWith("google", "customer-state");
  });
});
