import { createInfrastructureRouter } from "./modules/settings/infrastructure.routes.js";
import type { InfrastructureService } from "./modules/settings/infrastructure.service.js";
import { createAdminNotificationRouter } from "./modules/notifications/admin-notification.routes.js";
import type { AdminNotificationService } from "./modules/notifications/admin-notification.service.js";
import { dispatchOutbox } from "./modules/outbox/outbox.dispatch.js";
// DART CODE GUIDE | backend/src/application.ts
// الغرض: تجميع تطبيق Express: الأمان وCORS والـrate limits والـrouters ومعالجة الأخطاء.
import cors from "cors";
import cookieParser from "cookie-parser";
import express, { type Express, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import type { Logger } from "pino";
import type { Pool } from "pg";
import { createWhatsAppWebhookRouter } from "./modules/outbox/whatsapp-webhook.routes.js";
import type { AppConfig } from "./config/env.js";
import { AppError } from "./http/app-error.js";
import { createErrorHandler } from "./middleware/error-handler.js";
import { notFoundHandler } from "./middleware/not-found.js";
import { requestContext } from "./middleware/request-context.js";
import { representativeLocationAccess } from "./middleware/representative-location-access.js";
import { staffFieldAccess } from "./middleware/staff-field-access.js";
import { sharedRateLimitStore } from "./security/shared-rate-limit.js";
import {
  createHealthRouter,
  type HealthDependencies,
} from "./modules/health/health.routes.js";
import { createIdentityRouter } from "./modules/identity/identity.routes.js";
import { createCustomerPasswordlessRouter } from "./modules/identity/customer-passwordless.routes.js";
import { createCustomerEmailLinkRouter } from "./modules/identity/customer-email-link.routes.js";
import type { CustomerEmailLinkService } from "./modules/identity/customer-email-link.service.js";
import type { CustomerEmailAuthService } from "./modules/identity/customer-email-auth.service.js";
import type { CustomerPasskeyService } from "./modules/identity/customer-passkeys.service.js";
import { createSocialAuthRouter } from "./modules/identity/social-auth.routes.js";
import { createStaffOnboardingRouter } from "./modules/identity/staff-onboarding.routes.js";
import { createStaffManagementRouter } from "./modules/identity/staff-management.routes.js";
import type { IdentityService } from "./modules/identity/identity.service.js";
import type { SocialAuthService } from "./modules/identity/social-auth.service.js";
import { createCatalogRouter } from "./modules/catalog/catalog.routes.js";
import type { CatalogService } from "./modules/catalog/catalog.service.js";
import { createCatalogAssetRouter } from "./modules/catalog/catalog.asset.routes.js";
import type { CatalogAssetService } from "./modules/catalog/catalog.asset.service.js";
import { createCommerceRouter } from "./modules/commerce/commerce.routes.js";
import type { CommerceService } from "./modules/commerce/commerce.service.js";
import { createSiteSettingsRouter } from "./modules/settings/site-settings.routes.js";
import type { SiteSettingsService } from "./modules/settings/site-settings.service.js";
import { createDashboardStateRouter } from "./modules/dashboard/dashboard-state.routes.js";
import type { DashboardStateService } from "./modules/dashboard/dashboard-state.service.js";
import { createCustomerInteractionRouter } from "./modules/commerce/customer-interaction.routes.js";
import type { CustomerInteractionService } from "./modules/commerce/customer-interaction.service.js";
import { createPlatformAdminRouter } from "./modules/platform/platform-admin.routes.js";
import type { PlatformAdminService } from "./modules/platform/platform-admin.service.js";
import { createFinanceRouter } from "./modules/finance/finance.routes.js";
import type { FinanceService } from "./modules/finance/finance.service.js";
import { createTrafficAnalyticsRouter } from "./modules/analytics/traffic-analytics.routes.js";
import type { TrafficAnalyticsService } from "./modules/analytics/traffic-analytics.service.js";
import type { OperationalAlertService } from "./modules/monitoring/operational-alert.service.js";
import { createOutboxRouter } from "./modules/outbox/outbox.routes.js";
import type { OutboxService } from "./modules/outbox/outbox.service.js";
import type { MaintenanceResult } from "./modules/outbox/maintenance.js";
import type { BirthdayMessagingService } from "./modules/outbox/birthday-messaging.service.js";
import { createBirthdayMessagingRouter } from "./modules/outbox/birthday-messaging.routes.js";
import { createWaitingRouter } from "./modules/waiting/waiting.routes.js";
import type { WaitingService } from "./modules/waiting/waiting.service.js";
import { createPromotionRouter } from "./modules/promotions/promotion.routes.js";
import type { PromotionService } from "./modules/promotions/promotion.service.js";
import { createDartCardDrawRouter } from "./modules/loyalty/dart-card-draw.routes.js";
import type { DartCardDrawService } from "./modules/loyalty/dart-card-draw.service.js";
import { createSetRouter } from "./modules/sets/set.routes.js";
import type { SetService } from "./modules/sets/set.service.js";
import { createSetCartRouter } from "./modules/sets/set-cart.routes.js";
import type { SetCartService } from "./modules/sets/set-cart.service.js";
import { createNewsRouter } from "./modules/news/news.routes.js";
import type { NewsService } from "./modules/news/news.service.js";
import { createCustomerNotificationRouter } from "./modules/notifications/notification.routes.js";
import type { CustomerNotificationService } from "./modules/notifications/notification.service.js";
import { createChangeRouter } from "./modules/changes/change.routes.js";
import type { ChangeFeed } from "./modules/changes/change-feed.js";

import type { StaffGoogleAuthService } from "./modules/identity/staff-google-auth.service.js";

export interface AppDependencies extends HealthDependencies {
  logger: Logger;
  changeFeed?: ChangeFeed;
  identityService?: IdentityService;
  customerEmailAuthService?: CustomerEmailAuthService;
  customerEmailLinkService?: CustomerEmailLinkService;
  customerPasskeyService?: CustomerPasskeyService;
  socialAuthService?: SocialAuthService;
  staffGoogleAuthService?: StaffGoogleAuthService;
  catalogService?: CatalogService;
  catalogAssetService?: CatalogAssetService;
  commerceService?: CommerceService;
  promotionService?: PromotionService;
  dartCardDrawService?: DartCardDrawService;
  setService?: SetService;
  setCartService?: SetCartService;
  newsService?: NewsService;
  customerNotificationService?: CustomerNotificationService;
  adminNotificationService?: AdminNotificationService;
  siteSettingsService?: SiteSettingsService;
  dashboardStateService?: DashboardStateService;
  customerInteractionService?: CustomerInteractionService;
  platformAdminService?: PlatformAdminService;
  financeService?: FinanceService;
  trafficAnalyticsService?: TrafficAnalyticsService;
  outboxService?: OutboxService;
  infrastructureService?: InfrastructureService;
  whatsappWebhookPool?: Pool;
  birthdayMessagingService?: BirthdayMessagingService;
  maintenanceJob?: () => Promise<void | MaintenanceResult>;
  waitingService?: WaitingService;
  operationalAlerts?: Pick<OperationalAlertService, "report">;
}

// Vercel's Express builder resolves Helmet's callable default export as a module namespace.
// Keep runtime behavior unchanged while presenting the middleware factory shape to TypeScript.
const createHelmetMiddleware = helmet as unknown as () => RequestHandler;

// Only these anonymous read-only paths avoid a write to PostgreSQL per view.
// Never whitelist account, checkout, admin, reservations, or mutation endpoints.
const PUBLIC_READ_LIMIT_PATHS = new Set([
  "/api/v1/catalog", "/api/v1/catalog/version", "/api/v1/catalog/changes", "/api/v1/site-settings",
  "/api/v1/sets", "/api/v1/sets/settings", "/api/v1/reviews",
]);

export function isPublicReadRateLimitPath(method: string, path: string): boolean {
  return (method === "GET" || method === "HEAD") && PUBLIC_READ_LIMIT_PATHS.has(path);
}

export function createApp(config: AppConfig, dependencies: AppDependencies): Express {
  const app = express();
  app.disable("x-powered-by");
  if (config.trustProxyHops > 0) app.set("trust proxy", config.trustProxyHops);

  app.use(requestContext(dependencies.logger));
  app.use(createHelmetMiddleware());
  app.use(
    cors({
      credentials: true,
      origin(origin, callback) {
        if (!origin || config.corsOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new AppError(403, "ORIGIN_NOT_ALLOWED", "The request origin is not allowed"));
      },
    }),
  );
  // Mount before JSON parsing to preserve the exact signed bytes from Meta.
  // The handler has a strict 256 KB body limit and rejects unsigned requests.
  if (dependencies.whatsappWebhookPool) {
    app.use("/api/v1/webhooks/whatsapp", createWhatsAppWebhookRouter(dependencies.whatsappWebhookPool, config,
      dependencies.commerceService ? reply => dependencies.commerceService!.orderWhatsAppReply(reply) : undefined,
      () => dispatchOutbox(dependencies.outboxService, 5)));
  }
  // Cheap per-instance protection for public reads; enforce distributed DDoS
  // policy at Vercel WAF. All writes and private routes keep the shared limiter.
  app.use(
    rateLimit({
      skip: request => !isPublicReadRateLimitPath(request.method, request.path),
      windowMs: config.rateLimitWindowMs,
      limit: config.rateLimitMax,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      handler(_request, response) {
        const value = response.getHeader("x-request-id");
        response.status(429).json({
          error: {
            code: "RATE_LIMITED", message: "Too many requests",
            requestId: typeof value === "string" || typeof value === "number" ? String(value) : "unknown",
          },
        });
      },
    }),
  );
  app.use(
    rateLimit({
      store: sharedRateLimitStore(config, "application"),
      skip: request => request.path === "/api/v1/health/live" ||
        isPublicReadRateLimitPath(request.method, request.path),
      windowMs: config.rateLimitWindowMs,
      limit: config.rateLimitMax,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      handler(_request, response) {
        const value = response.getHeader("x-request-id");
        response.status(429).json({
          error: {
            code: "RATE_LIMITED",
            message: "Too many requests",
            requestId:
              typeof value === "string" || typeof value === "number" ? String(value) : "unknown",
          },
        });
      },
    }),
  );
  // Keep ordinary API bodies small. Only the few transitional bulk/image endpoints
  // get larger parsers, which limits memory-amplification and JSON-body DoS exposure.
  app.use(
    ["/api/v1/admin/catalog/assets", "/api/v1/admin/news/assets"],
    express.json({ limit: "6mb", strict: true }),
  );
  app.use(
    "/api/v1/representatives/register",
    express.json({ limit: "5mb", strict: true }),
  );
  app.use(
    [
      "/api/v1/admin/catalog-state",
      "/api/v1/admin/orders-state",
      "/api/v1/admin/domain-state",
    ],
    express.json({ limit: "4mb", strict: true }),
  );
  app.use(express.json({ limit: "512kb", strict: true }));
  app.use(cookieParser());
  app.use(representativeLocationAccess);
  app.use(staffFieldAccess);
  app.use((_request, response, next) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Pragma", "no-cache");
    next();
  });

  app.use("/api/v1/health", createHealthRouter({ ...dependencies, directChanges: Boolean(dependencies.changeFeed) }));
  if (dependencies.changeFeed && dependencies.identityService) app.use("/api/v1", createChangeRouter(dependencies.changeFeed, dependencies.identityService, config));
  if (dependencies.identityService) {
    if (dependencies.adminNotificationService) app.use("/api/v1",createAdminNotificationRouter(dependencies.adminNotificationService,dependencies.identityService,config,dependencies.outboxService));
    if (dependencies.customerNotificationService) app.use("/api/v1",createCustomerNotificationRouter(dependencies.customerNotificationService,dependencies.identityService,config));
    if (dependencies.birthdayMessagingService && dependencies.outboxService) app.use("/api/v1",
      createBirthdayMessagingRouter(dependencies.birthdayMessagingService,dependencies.identityService,config,dependencies.outboxService));
    if (dependencies.customerEmailAuthService && dependencies.customerPasskeyService) {
      app.use("/api/v1", createCustomerPasswordlessRouter(
        dependencies.identityService, dependencies.customerEmailAuthService,
        dependencies.customerPasskeyService, config, dependencies.outboxService,
      ));
    }
    if (dependencies.customerEmailLinkService) {
      app.use("/api/v1", createCustomerEmailLinkRouter(
        dependencies.customerEmailLinkService, dependencies.identityService,
        config, dependencies.outboxService,
      ));
    }
    app.use(
      "/api/v1",
      createIdentityRouter(
        dependencies.identityService,
        config,
        dependencies.outboxService,
      ),
    );
    app.use(
      "/api/v1",
      createStaffOnboardingRouter(
        dependencies.identityService,
        config,
        dependencies.outboxService,
        dependencies.logger,
        dependencies.staffGoogleAuthService,
      ),
    );
    if (dependencies.socialAuthService) {
      app.use(
        "/api/v1",
        createSocialAuthRouter(
          dependencies.socialAuthService,
          dependencies.identityService,
          config,
        ),
      );
    }
    app.use(
      "/api/v1",
      createStaffManagementRouter(
        dependencies.identityService,
        config,
        dependencies.outboxService,
      ),
    );

    if (dependencies.catalogService) {
      app.use(
        "/api/v1",
        createCatalogRouter(
          dependencies.catalogService,
          dependencies.identityService,
          config,
          dependencies.outboxService,
        ),
      );
    }
    if (dependencies.catalogAssetService) {
      app.use(
        "/api/v1",
        createCatalogAssetRouter(
          dependencies.catalogAssetService,
          dependencies.identityService,
          config,
        ),
      );
    }
    if (dependencies.setService) {
      app.use(
        "/api/v1",
        createSetRouter(
          dependencies.setService,
          dependencies.identityService,
          config,
        ),
      );
    }
    if (dependencies.newsService && dependencies.catalogAssetService) {
      app.use("/api/v1", createNewsRouter(dependencies.newsService, dependencies.catalogAssetService,
        dependencies.identityService, config));
    }
    if (dependencies.setCartService) {
      app.use(
        "/api/v1",
        createSetCartRouter(
          dependencies.setCartService,
          dependencies.identityService,
          config,
        ),
      );
    }
    // Promotions must run before Commerce so server-side eligibility can normalize
    // the promotion code without moving the final order write out of CommerceService.
    if (dependencies.promotionService) {
      app.use(
        "/api/v1",
        createPromotionRouter(
          dependencies.promotionService,
          dependencies.identityService,
          config,
        ),
      );
    }
    if (dependencies.commerceService) {
      app.use(
        "/api/v1",
        createCommerceRouter(
          dependencies.commerceService,
          dependencies.identityService,
          config,
          dependencies.outboxService,
        ),
      );
    }
    if (dependencies.dartCardDrawService) {
      app.use(
        "/api/v1",
        createDartCardDrawRouter(
          dependencies.dartCardDrawService,
          dependencies.identityService,
          config,
        ),
      );
    }
    if (dependencies.waitingService) {
      app.use(
        "/api/v1",
        createWaitingRouter(
          dependencies.waitingService,
          dependencies.identityService,
          config,
          dependencies.outboxService,
        ),
      );
    }
    if (dependencies.infrastructureService) app.use("/api/v1", createInfrastructureRouter(dependencies.infrastructureService, dependencies.identityService, config, dependencies.outboxService));
    if (dependencies.siteSettingsService) {
      app.use(
        "/api/v1",
        createSiteSettingsRouter(
          dependencies.siteSettingsService,
          dependencies.identityService,
          config,
        ),
      );
    }
    if (dependencies.dashboardStateService) {
      app.use(
        "/api/v1",
        createDashboardStateRouter(
          dependencies.dashboardStateService,
          dependencies.identityService,
          config,
        ),
      );
    }
    if (dependencies.customerInteractionService) {
      app.use(
        "/api/v1",
        createCustomerInteractionRouter(
          dependencies.customerInteractionService,
          dependencies.identityService,
          config,
          dependencies.outboxService,
        ),
      );
    }
    if (dependencies.platformAdminService) {
      app.use(
        "/api/v1",
        createPlatformAdminRouter(
          dependencies.platformAdminService,
          dependencies.identityService,
          config,
        ),
      );
    }
    if (dependencies.financeService) {
      app.use(
        "/api/v1",
        createFinanceRouter(
          dependencies.financeService,
          dependencies.identityService,
          config,
        ),
      );
    }
    if (dependencies.trafficAnalyticsService) {
      app.use(
        "/api/v1",
        createTrafficAnalyticsRouter(
          dependencies.trafficAnalyticsService,
          dependencies.identityService,
          config,
        ),
      );
    }
  }

  if (dependencies.outboxService) {
    app.use("/api/v1", createOutboxRouter(dependencies.outboxService, config, dependencies.maintenanceJob, dependencies.infrastructureService ? request => dependencies.infrastructureService!.automaticAllowed(request.get("x-dart-policy-revision")) : undefined));
  }

  app.use(notFoundHandler);
  app.use(createErrorHandler(dependencies.operationalAlerts));
  return app;
}
