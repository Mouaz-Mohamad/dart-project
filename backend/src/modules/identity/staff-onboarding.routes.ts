// DART CODE GUIDE | backend/src/modules/identity/staff-onboarding.routes.ts
// الغرض: تعريف HTTP routes: يتحقق من الإدخال والصلاحيات ثم يمرر العمل إلى الـService.
import { Router, type Request, type Response } from "express";
import type { Logger } from "pino";
import { sharedRateLimitStore } from "../../security/shared-rate-limit.js";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import { AppError } from "../../http/app-error.js";
import { STAFF_CSRF_COOKIE_NAME, staffSessionCookieName } from "../../security/account-cookies.js";
import type { IdentityService } from "./identity.service.js";
import type { OutboxService } from "../outbox/outbox.service.js";
import type { StaffGoogleAuthService } from "./staff-google-auth.service.js";
import { randomToken } from "../../security/crypto.js";

function limiter(config: object, scope: string) {
  return rateLimit({
    store: sharedRateLimitStore(config, scope),
    windowMs: 15 * 60_000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });
}

function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.trim().toLowerCase().split("@");
  return domain ? `${local.slice(0, 1) || "*"}***@${domain}` : "***";
}

async function recentStaffEmailFailure(
  outbox: OutboxService,
  email: string,
): Promise<Record<string, unknown> | null> {
  try {
    const recipient = maskEmail(email);
    const events = await outbox.recentEvents(20);
    return (
      events.find(
        (event) =>
          String(event.eventType || "") === "STAFF_EMAIL_ACCESS_CODE_REQUESTED" &&
          String(event.recipient || "") === recipient &&
          String(event.status || "") === "failed",
      ) || null
    );
  } catch {
    return null;
  }
}

function setCookies(
  response: Response,
  config: Pick<AppConfig, "nodeEnv" | "sessionCookieName" | "sessionCookieSameSite">,
  session: { sessionToken: string; csrfToken: string; expiresAt: Date },
): void {
  const secure =
    config.nodeEnv === "production" || config.sessionCookieSameSite === "none";
  response.cookie(staffSessionCookieName(config.sessionCookieName), session.sessionToken, {
    httpOnly: true,
    secure,
    sameSite: config.sessionCookieSameSite,
    path: "/api/v1",
    expires: session.expiresAt,
  });
  response.cookie(STAFF_CSRF_COOKIE_NAME, session.csrfToken, {
    httpOnly: false,
    secure,
    sameSite: config.sessionCookieSameSite,
    path: "/",
    expires: session.expiresAt,
  });
}

export function createStaffOnboardingRouter(
  service: IdentityService,
  config: Pick<
    AppConfig,
    "nodeEnv" | "sessionCookieName" | "sessionCookieSameSite"
  >,
  outbox?: OutboxService,
  logger?: Logger,
  google?: StaffGoogleAuthService,
): Router {
  const router = Router();

  const googleCookie = "dart_staff_google_browser";
  const googleCookieOptions = {
    httpOnly: true,
    secure: config.nodeEnv === "production" || config.sessionCookieSameSite === "none",
    sameSite: "lax" as const,
    path: "/api/v1",
  };
  router.get("/admin/auth/google/config", (_request, response) => {
    response.json({ enabled: google?.enabled() === true });
  });
  if (google) {
    router.get("/admin/auth/google/start", limiter(config, "staff-google-start"), async (_request, response) => {
      response.setHeader("Referrer-Policy", "no-referrer");
      try {
        const browserToken = randomToken();
        const url = await google.start(browserToken);
        response.cookie(googleCookie, browserToken, { ...googleCookieOptions, maxAge: 30 * 60_000 });
        response.redirect(303, url);
      } catch {
        response.redirect(303, google.dashboardUrl("unavailable"));
      }
    });
    const googleCallback = async (request: Request, response: Response) => {
      response.setHeader("Referrer-Policy", "no-referrer");
      response.clearCookie(googleCookie, googleCookieOptions);
      try {
        const body = z.object({
          state: z.string().max(100), code: z.string().max(4096).optional(),
          error: z.string().max(200).optional(),
        }).parse(request.query);
        const session = await google.complete(
          body.state, String(request.cookies?.[googleCookie] || ""), body.error ? "" : body.code || "",
          { requestId: String(request.id), ...(request.ip ? { ipAddress: request.ip } : {}),
            ...(request.get("user-agent") ? { userAgent: request.get("user-agent")! } : {}) },
        );
        setCookies(response, config, session);
        response.redirect(303, google.dashboardUrl());
      } catch (error) {
        const code = error instanceof AppError ? error.code : "";
        const reason = code === "DASHBOARD_ACCESS_DENIED" ? "denied" :
          code === "STAFF_GOOGLE_CANCELLED" ? "cancelled" :
          code === "STAFF_GOOGLE_STATE_INVALID" ? "expired" : "failed";
        response.redirect(303, google.dashboardUrl(reason));
      }
    };
    router.get("/admin/auth/google/callback", limiter(config, "staff-google-callback"), googleCallback);
    // Reuse Google's registered customer callback. Staff states are distinct,
    // browser-bound and consumed by the Staff service; ordinary customer states pass through.
    router.get("/auth/social/google/callback", (request, _response, next) => {
      if (!String(request.query.state || "").startsWith("staff.")) return next("route");
      next();
    }, limiter(config, "staff-google-shared-callback"), googleCallback);
  }

  async function startOrResend(request: Request, response: Response) {
    const body = z.object({ email: z.email().max(254) }).parse(request.body);
    if (!outbox?.configured("email")) {
      throw new AppError(
        503,
        "EMAIL_DELIVERY_UNAVAILABLE",
        "Dart email delivery is temporarily unavailable. Please try again shortly.",
      );
    }
    const result = await service.startStaffEmailAccess(body.email, {
      requestId: String(request.id),
      ...(request.ip ? { ipAddress: request.ip } : {}),
      ...(request.get("user-agent")
        ? { userAgent: request.get("user-agent")! }
        : {}),
    });

    if (result.deliveryQueued) {
      const eventKey = `staff-email-access-code:${result.challengeId}`;
      try {
        const delivery = await outbox.processBatch(1, eventKey);
        if (delivery.published !== 1) {
          const failedEvent = await recentStaffEmailFailure(outbox, body.email);
          logger?.warn(
            {
              eventKey,
              claimed: delivery.claimed,
              published: delivery.published,
              failed: delivery.failed,
              lastError: failedEvent?.lastError || null,
            },
            "Staff access email was not delivered immediately and remains queued",
          );
        }
      } catch (error) {
        const failedEvent = await recentStaffEmailFailure(outbox, body.email);
        logger?.warn(
          {
            eventKey,
            errorName: error instanceof Error ? error.name : "Error",
            lastError: failedEvent?.lastError || null,
          },
          "Staff access email dispatch failed and remains queued",
        );
      }
    }

    response.status(202).json({
      challengeId: result.challengeId,
      expiresAt: result.expiresAt.toISOString(),
      message: "If this email is allowed, a verification code has been sent.",
    });
  }

  router.post("/admin/auth/email/start", limiter(config, "staff-1"), startOrResend);
  router.post("/admin/auth/email/resend", limiter(config, "staff-2"), startOrResend);

  router.post("/admin/auth/email/verify", limiter(config, "staff-3"), async (request, response) => {
    const body = z.object({
      challengeId: z.uuid(),
      code: z.string().regex(/^\d{6}$/),
    }).parse(request.body);
    const session = await service.verifyStaffEmailAccess(
      body.challengeId,
      body.code,
      {
        requestId: String(request.id),
        ...(request.ip ? { ipAddress: request.ip } : {}),
        ...(request.get("user-agent")
          ? { userAgent: request.get("user-agent")! }
          : {}),
      },
    );
    setCookies(response, config, session);
    response.status(200).json({
      user: await service.profile(session.account),
      permissions: session.account.permissions,
      csrfToken: session.csrfToken,
    });
  });

  return router;
}
