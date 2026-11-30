// DART CODE GUIDE | backend/tests/identity.routes.test.ts
// الغرض: اختبار آلي للـBackend يحمي سلوكًا مهمًا من الرجوع أو الكسر.
import pino from "pino";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/application.js";
import type { AppConfig } from "../src/config/env.js";
import type { IdentityService } from "../src/modules/identity/identity.service.js";
import type { CustomerEmailAuthService } from "../src/modules/identity/customer-email-auth.service.js";
import type { CustomerPasskeyService } from "../src/modules/identity/customer-passkeys.service.js";
import type { AuthenticatedAccount, IssuedSession } from "../src/modules/identity/identity.types.js";
import type { OutboxService } from "../src/modules/outbox/outbox.service.js";
import { hashCsrfToken } from "../src/security/session-token.js";

const config: AppConfig = {
  nodeEnv: "test",
  port: 4000,
  databaseUrl: "postgresql://unused",
  databaseSsl: false,
  databasePoolMax: 1,
  corsOrigins: ["http://localhost:4173"],
  trustProxyHops: 0,
  rateLimitWindowMs: 60_000,
  rateLimitMax: 100,
  logLevel: "silent",
  allowDevelopmentSeed: false,
  authPepper: "route-test-auth-pepper-with-at-least-32-characters",
  sessionCookieName: "dart_session",
  sessionCookieSameSite: "strict",
  sessionTtlDays: 30,
  emailOtpTtlMinutes: 10,
  mfaEncryptionKey: Buffer.alloc(32, 3),
  emailProvider: "disabled",
  smtpHost: null,
  smtpPort: 587,
  smtpSecure: false,
  smtpUser: null,
  smtpPass: null,
  emailFrom: null,
  outboxCronSecret: null,
  outboxBatchSize: 20,
};

const sessionId = "123e4567-e89b-12d3-a456-426614174000";
const familyId = "123e4567-e89b-12d3-a456-426614174001";
const secret = "a".repeat(43);
const csrf = "csrf-route-test-token";
const representativeImage = `data:image/webp;base64,${"A".repeat(120)}`;

function account(overrides: Partial<AuthenticatedAccount> = {}): AuthenticatedAccount {
  return {
    userId: "123e4567-e89b-12d3-a456-426614174002",
    accountType: "customer",
    status: "active",
    email: "customer@example.com",
    emailVerified: true,
    mustChangePassword: false,
    sessionId,
    sessionFamilyId: familyId,
    csrfTokenHash: hashCsrfToken(csrf, config.authPepper),
    mfaRequired: false,
    mfaSatisfied: true,
    permissions: ["profile.read_own", "sessions.read_own", "sessions.revoke_own"],
    ...overrides,
  };
}

function issued(auth = account()): IssuedSession {
  return {
    account: auth,
    sessionToken: `${sessionId}.${secret}`,
    csrfToken: csrf,
    expiresAt: new Date(Date.now() + 86_400_000),
  };
}

function profile(auth = account()) {
  return {
    id: auth.userId,
    accountType: auth.accountType,
    code: auth.accountType === "customer" ? "DR-1" : "ST-1",
    name: "Test Account",
    email: auth.email,
    phones: ["01012345678"],
    status: auth.status,
    emailVerified: auth.emailVerified,
    mustChangePassword: auth.mustChangePassword,
    birthday: null,
  };
}

function fakeService(auth = account()) {
  return {
    registerCustomer: vi.fn().mockResolvedValue(issued(auth)),
    registerRepresentative: vi.fn().mockResolvedValue({
      userId: "123e4567-e89b-12d3-a456-426614174008",
      representativeCode: "REP-1",
      status: "pending_approval",
    }),
    login: vi.fn().mockResolvedValue(issued(auth)),
    loginCustomer: vi.fn().mockResolvedValue(issued(auth)),
    requestPasswordReset: vi.fn().mockResolvedValue({
      challengeId: "123e4567-e89b-12d3-a456-426614174009",
      expiresAt: new Date("2026-09-22T10:10:00.000Z"),
    }),
    resetPasswordWithOtp: vi.fn().mockResolvedValue(undefined),
    changeCustomerPassword: vi.fn().mockResolvedValue(issued(auth)),
    startStaffEmailAccess: vi.fn().mockResolvedValue({
      challengeId: "123e4567-e89b-12d3-a456-426614174004",
      expiresAt: new Date(Date.now() + 600_000),
      deliveryQueued: true,
    }),
    verifyStaffEmailAccess: vi.fn().mockResolvedValue(issued(auth)),
    profile: vi.fn().mockResolvedValue(profile(auth)),
    authenticate: vi.fn().mockResolvedValue(auth),
    renewCustomerSession: vi.fn().mockResolvedValue(issued(auth)),
    logout: vi.fn().mockResolvedValue(undefined),
    decideRepresentative: vi.fn().mockResolvedValue(undefined),
  } as unknown as IdentityService;
}

function passwordlessApp(settings: AppConfig = config) {
  const service=fakeService();
  const email={
    startLogin:vi.fn().mockResolvedValue({challengeId:"123e4567-e89b-12d3-a456-426614174011",expiresAt:new Date(Date.now()+300000).toISOString(),sent:true,emailDisplay:"customer@example.com"}),
    startSignup:vi.fn().mockResolvedValue({challengeId:"123e4567-e89b-12d3-a456-426614174012",expiresAt:new Date(Date.now()+300000).toISOString(),sent:true,emailDisplay:"customer@example.com"}),
    verify:vi.fn().mockResolvedValue(issued()),
  };
  const passkeys={
    authenticationOptions:vi.fn().mockResolvedValue({challengeId:"123e4567-e89b-12d3-a456-426614174013",options:{challenge:"test",rpId:"localhost"}}),
    registrationOptions:vi.fn().mockResolvedValue({challengeId:"123e4567-e89b-12d3-a456-426614174014",options:{}}),
    register:vi.fn().mockResolvedValue({registered:true}),
    authenticate:vi.fn().mockResolvedValue(issued()),
  };
  const outbox={
    configured:vi.fn().mockReturnValue(true),
    processBatch:vi.fn().mockResolvedValue({configured:true,claimed:0,published:0,failed:0,uncertain:0,terminal:0}),
  };
  const application=createApp(settings,{
    databasePing:async()=>undefined,identityService:service,
    customerEmailAuthService:email as unknown as CustomerEmailAuthService,
    customerPasskeyService:passkeys as unknown as CustomerPasskeyService,
    outboxService:outbox as unknown as OutboxService,
    logger:pino({level:"silent"}),startedAt:new Date("2026-09-20T00:00:00.000Z"),version:"test",
  });
  return {application,email,passkeys,service};
}

function app(service: IdentityService, outboxService?: OutboxService) {
  return createApp(config, {
    databasePing: async () => undefined,
    identityService: service,
    ...(outboxService ? { outboxService } : {}),
    logger: pino({ level: "silent" }),
    startedAt: new Date("2026-09-20T00:00:00.000Z"),
    version: "test",
  });
}

describe("identity HTTP boundaries", () => {
  it("requires Staff, customers.manage, MFA and CSRF for unified customer creation", async () => {
    const body = { name:"Test Customer",phone1:"01012345678",birthday:"2000-01-01" };
    for (const auth of [account(), account({accountType:"staff",permissions:[]}),
      account({accountType:"staff",permissions:["customers.manage"],mfaRequired:true,mfaSatisfied:false})]) {
      const service=fakeService(auth), create=vi.fn(); Object.assign(service,{adminCreateCustomer:create});
      const response=await request(app(service)).post("/api/v1/admin/customers")
        .set("Cookie",`dart_session_staff=${sessionId}.${secret}`).set("X-CSRF-Token",csrf).send(body);
      expect(response.status).toBe(403); expect(create).not.toHaveBeenCalled();
    }
    const auth=account({accountType:"staff",permissions:["customers.manage"],mfaRequired:true,mfaSatisfied:true});
    const service=fakeService(auth), create=vi.fn().mockResolvedValue({id:auth.userId}); Object.assign(service,{adminCreateCustomer:create});
    const missingCsrf=await request(app(service)).post("/api/v1/admin/customers").set("Cookie",`dart_session_staff=${sessionId}.${secret}`).send(body);
    expect(missingCsrf.status).toBe(403); expect(create).not.toHaveBeenCalled();
    const allowed=await request(app(service)).post("/api/v1/admin/customers").set("Cookie",`dart_session_staff=${sessionId}.${secret}`).set("X-CSRF-Token",csrf).send(body);
    expect(allowed.status).toBe(200); expect(create).toHaveBeenCalledWith(auth,body,expect.any(Object));
  });

  it("queues an email OTP password reset without revealing whether the account exists", async () => {
    const service = fakeService();
    const outbox = {
      processBatch: vi.fn().mockResolvedValue({
        configured: true,
        claimed: 1,
        published: 1,
        failed: 0,
      }),
    } as unknown as OutboxService;
    const response = await request(app(service, outbox))
      .post("/api/v1/auth/forgot-password")
      .send({ identifier: "representative@example.com", accountType: "representative" });

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      challengeId: "123e4567-e89b-12d3-a456-426614174009",
    });
    expect(service.requestPasswordReset).toHaveBeenCalledWith(
      "representative",
      "representative@example.com",
      expect.any(Object),
    );
    expect(outbox.processBatch).toHaveBeenCalledWith(1, "password-reset-code:123e4567-e89b-12d3-a456-426614174009");
  });

  it("requires the OTP flow to finish by setting a new password", async () => {
    const service = fakeService();
    const response = await request(app(service))
      .post("/api/v1/auth/reset-password")
      .send({
        challengeId: "123e4567-e89b-12d3-a456-426614174009",
        code: "123456",
        password: "NewCustomerPassword123",
        confirmation: "NewCustomerPassword123",
      });

    expect(response.status).toBe(200);
    expect(service.resetPasswordWithOtp).toHaveBeenCalledWith(
      "123e4567-e89b-12d3-a456-426614174009",
      "123456",
      "NewCustomerPassword123",
      expect.any(Object),
    );
  });

  it("does not expose retired token exchange, Staff password or Staff TOTP routes", async () => {
    const application = app(fakeService());

    const responses = [
      await request(application)
        .post("/api/v1/admin/auth/google/exchange")
        .send({ accessToken: "x".repeat(40) }),
      await request(application)
        .post("/api/v1/admin/auth/login")
        .send({
          identifier: "owner@example.com",
          password: "StrongPassword123",
        }),
      await request(application).post("/api/v1/admin/auth/mfa/setup").send({}),
      await request(application)
        .post("/api/v1/admin/auth/mfa/confirm")
        .send({ token: "123456" }),
    ];
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe("ROUTE_NOT_FOUND");
    }
    const google = await request(application).get("/api/v1/admin/auth/google/config");
    expect(google.status).toBe(200);
    expect(google.body).toEqual({ enabled: false });
  });

  it("does not treat a public Supabase key as a Dart dashboard session", async () => {
    const response = await request(app(fakeService()))
      .get("/api/v1/admin/staff")
      .set("apikey", "sb_publishable_public_test")
      .set("Authorization", "Bearer public-supabase-token");
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("AUTH_REQUIRED");
  });

  it("does not claim a Staff email code was sent when SMTP is disabled", async () => {
    const service = fakeService();
    const outbox = {
      configured: vi.fn().mockReturnValue(false),
    } as unknown as OutboxService;
    const response = await request(app(service, outbox))
      .post("/api/v1/admin/auth/email/start")
      .send({ email: "owner@example.com" });
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("EMAIL_DELIVERY_UNAVAILABLE");
    expect(service.startStaffEmailAccess).not.toHaveBeenCalled();
  });

  it("keeps the Staff email request generic when immediate SMTP delivery fails", async () => {
    const service = fakeService();
    const outbox = {
      configured: vi.fn().mockReturnValue(true),
      processBatch: vi.fn().mockResolvedValue({
        configured: true,
        claimed: 1,
        published: 0,
        failed: 1,
      }),
    } as unknown as OutboxService;
    const response = await request(app(service, outbox))
      .post("/api/v1/admin/auth/email/start")
      .send({ email: "owner@example.com" });
    expect(response.status).toBe(202);
    expect(response.body.message).toBe(
      "If this email is allowed, a verification code has been sent.",
    );
    expect(outbox.processBatch).toHaveBeenCalledWith(
      1,
      "staff-email-access-code:123e4567-e89b-12d3-a456-426614174004",
    );
  });

  it("sets a secure Dart session after a valid Staff email code", async () => {
    const staff = account({
      accountType: "staff",
      email: "owner@example.com",
      permissions: ["staff.read", "staff.manage"],
      mfaRequired: false,
      mfaSatisfied: true,
    });
    const service = fakeService(staff);
    const response = await request(app(service))
      .post("/api/v1/admin/auth/email/verify")
      .send({
        challengeId: "123e4567-e89b-12d3-a456-426614174004",
        code: "123456",
      });
    expect(response.status).toBe(200);
    expect(service.verifyStaffEmailAccess).toHaveBeenCalled();
    const cookies = response.headers["set-cookie"] as unknown as string[];
    expect(cookies.some((value) => value.startsWith("dart_session_staff=") && value.includes("HttpOnly"))).toBe(true);
    expect(cookies.some((value) => value.startsWith("dart_staff_csrf=") && !value.includes("HttpOnly"))).toBe(true);
  });

  it("requires email verification before issuing any registration session", async () => {
    const {application,email}=passwordlessApp();
    const response=await request(application).post("/api/v1/auth/register").send({
      name:"Test Customer",phone1:"01012345678",email:"customer@example.com",birthday:"2000-01-01",
    });
    expect(response.status).toBe(202);
    expect(response.body.challengeId).toBeDefined();
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(email.startSignup).toHaveBeenCalledTimes(1);
    expect((await request(application).post("/api/v1/auth/register").send({
      name:"Test Customer",phone1:"01012345678",birthday:"2000-01-01",
    })).status).toBe(422);
  });

  it("keeps customer password routes retired and representative passwords required", async () => {
    const service = fakeService(), application = app(service);
    expect((await request(application).post("/api/v1/representatives/login").send({ identifier: "rep@example.com" })).status).toBe(422);
    expect(service.login).not.toHaveBeenCalled();
    expect((await request(application).post("/api/v1/auth/forgot-password").send({identifier:"customer@example.com",accountType:"customer"})).status).toBe(422);
    expect(service.requestPasswordReset).not.toHaveBeenCalled();
    expect((await request(application).post("/api/v1/auth/change-password").send({})).status).toBe(404);
    expect((await request(application).post("/api/v1/auth/verify-email").send({})).status).toBe(404);
  });

  it("never issues an account session from a guessed email or phone", async () => {
    const {application,email}=passwordlessApp();
    const first=await request(application).post("/api/v1/auth/login").send({identifier:"customer@example.com"});
    expect(first.status).toBe(202);
    expect(first.headers["set-cookie"]).toBeUndefined();
    expect(first.body.challengeId).toBeDefined();
    expect(email.startLogin).toHaveBeenCalled();
    const verified=await request(application).post("/api/v1/auth/login/verify").send({
      challengeId:"123e4567-e89b-12d3-a456-426614174011",code:"123456",
    });
    expect(verified.status).toBe(200);
    expect(email.verify).toHaveBeenCalled();
    const cookies=verified.headers["set-cookie"] as unknown as string[];
    expect(cookies.some(row=>row.startsWith("dart_session=")&&row.includes("HttpOnly"))).toBe(true);
    expect(cookies.some(row=>row.startsWith("dart_csrf=")&&!row.includes("HttpOnly"))).toBe(true);
  });

  it("restores a customer without a CSRF helper and renews persistent cookies", async () => {
    const service = fakeService();
    const response = await request(app(service)).get("/api/v1/me")
      .set("Cookie", `dart_session=${sessionId}.${secret}`);
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body.csrfToken).toBe(csrf);
    expect(service.renewCustomerSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId }), `${sessionId}.${secret}`);
    const cookies = response.headers["set-cookie"] as unknown as string[];
    expect(cookies.every(value => value.includes("Expires="))).toBe(true);
    expect(cookies.some(value => value.startsWith("dart_session=") && value.includes("HttpOnly"))).toBe(true);
  });

  it("sets Secure SameSite=None cookies only after verified customer email", async () => {
    const productionConfig: AppConfig={...config,nodeEnv:"production",sessionCookieSameSite:"none"};
    const {application}=passwordlessApp(productionConfig);
    const response=await request(application).post("/api/v1/auth/login/verify").send({
      challengeId:"123e4567-e89b-12d3-a456-426614174011",code:"123456",
    });
    expect(response.status).toBe(200);
    const cookies=response.headers["set-cookie"] as unknown as string[];
    expect(cookies.every(value=>value.includes("SameSite=None")&&value.includes("Secure"))).toBe(true);
  });

  it("rejects an authenticated mutation without the matching CSRF token", async () => {
    const service = fakeService();
    const response = await request(app(service))
      .post("/api/v1/auth/logout")
      .set("Cookie", `dart_session=${sessionId}.${secret}`);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("CSRF_INVALID");
  });

  it("allows logout with the owned session and matching CSRF token", async () => {
    const service = fakeService();
    const response = await request(app(service))
      .post("/api/v1/auth/logout")
      .set("Cookie", `dart_session=${sessionId}.${secret}`)
      .set("X-CSRF-Token", csrf);
    expect(response.status).toBe(204);
  });

  it("blocks protected staff actions until MFA is satisfied", async () => {
    const staff = account({
      accountType: "staff",
      mfaRequired: true,
      mfaSatisfied: false,
      permissions: ["representatives.approve"],
    });
    const response = await request(app(fakeService(staff)))
      .post("/api/v1/admin/representatives/123e4567-e89b-12d3-a456-426614174009/approve")
      .set("Cookie", `dart_session_staff=${sessionId}.${secret}`)
      .set("X-CSRF-Token", csrf);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("MFA_REQUIRED");
  });

  it("requires the dedicated Staff cookie for dashboard access", async () => {
    const service = fakeService(account({ accountType: "staff" }));
    const websiteCookieOnly = await request(app(service))
      .get("/api/v1/admin/auth/me")
      .set("Cookie", `dart_session=${sessionId}.${secret}`);
    expect(websiteCookieOnly.status).toBe(401);
    const staffCookieOnly = await request(app(service))
      .get("/api/v1/admin/auth/me")
      .set("Cookie", `dart_session_staff=${sessionId}.${secret}`);
    expect(staffCookieOnly.status).toBe(200);
    expect(staffCookieOnly.body.user.accountType).toBe("staff");
  });

  it("does not accept the Staff cookie as a storefront login", async () => {
    const response = await request(app(fakeService()))
      .get("/api/v1/me")
      .set("Cookie", `dart_session_staff=${sessionId}.${secret}`);
    expect(response.status).toBe(401);
  });

  it("keeps simultaneous website and dashboard accounts independent", async () => {
    const customerId = "123e4567-e89b-12d3-a456-426614174098";
    const staffId = "123e4567-e89b-12d3-a456-426614174099";
    const customer = account({ accountType: "customer" });
    const staff = account({ accountType: "staff", permissions: ["staff.read"] });
    const service = fakeService(customer);
    vi.mocked(service.authenticate).mockImplementation(async (id) =>
      id === customerId ? customer : id === staffId ? staff : null,
    );
    vi.mocked(service.profile).mockImplementation(async (auth) => profile(auth));
    vi.mocked(service.renewCustomerSession).mockResolvedValue(issued(customer));
    const cookies = `dart_session=${customerId}.${secret}; dart_session_staff=${staffId}.${secret}`;

    const site = await request(app(service)).get("/api/v1/me").set("Cookie", cookies);
    const eye = await request(app(service)).get("/api/v1/admin/auth/me").set("Cookie", cookies);
    expect(site.status).toBe(200);
    expect(site.body.user.accountType).toBe("customer");
    expect(eye.status).toBe(200);
    expect(eye.body.user.accountType).toBe("staff");
  });

  it("Staff logout only clears Staff cookies and not the customer session", async () => {
    const service = fakeService(account({ accountType: "staff" }));
    const response = await request(app(service))
      .post("/api/v1/admin/auth/logout")
      .set("Cookie", `dart_session_staff=${sessionId}.${secret}; dart_session=customer-value`)
      .set("X-CSRF-Token", csrf);
    expect(response.status).toBe(204);
    const cookies = response.headers["set-cookie"] as unknown as string[];
    expect(cookies.some((row) => row.startsWith("dart_session_staff="))).toBe(true);
    expect(cookies.some((row) => row.startsWith("dart_staff_csrf="))).toBe(true);
    expect(cookies.some((row) => row.startsWith("dart_session="))).toBe(false);
    expect(cookies.some((row) => row.startsWith("dart_csrf="))).toBe(false);
  });

  it("Customer logout does not clear Staff cookies", async () => {
    const response = await request(app(fakeService()))
      .post("/api/v1/auth/logout")
      .set("Cookie", `dart_session=${sessionId}.${secret}`)
      .set("X-CSRF-Token", csrf);
    expect(response.status).toBe(204);
    const cookies = response.headers["set-cookie"] as unknown as string[];
    expect(cookies.some((row) => row.startsWith("dart_session="))).toBe(true);
    expect(cookies.some((row) => row.startsWith("dart_csrf="))).toBe(true);
    expect(cookies.some((row) => row.startsWith("dart_session_staff="))).toBe(false);
    expect(cookies.some((row) => row.startsWith("dart_staff_csrf="))).toBe(false);
  });

  it("accepts representative applications with private verification documents", async () => {
    const service = fakeService();
    const response = await request(app(service)).post("/api/v1/representatives/register").send({
      name: "Test Representative",
      email: "rep@example.com",
      phone1: "01012345678",
      nationalId: "29901011234567",
      address: "10 Test Street, Cairo, Egypt",
      password: "StrongPassword123",
      idFrontImage: representativeImage,
      idBackImage: representativeImage,
      faceImage: representativeImage,
    });
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      representativeCode: "REP-1",
      status: "pending_approval",
    });
  });
});
