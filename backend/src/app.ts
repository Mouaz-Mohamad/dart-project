import { AdminNotificationService } from "./modules/notifications/admin-notification.service.js";
// DART CODE GUIDE | backend/src/app.ts
// الغرض: إنشاء Runtime وربط الخدمات وقاعدة البيانات بالتطبيق، مع fallback آمن عند سوء الإعداد.
import express, { type Express } from "express";
import pino from "pino";
import { ChangeFeed, directListenerConnection } from "./modules/changes/change-feed.js";
import { readFile } from "node:fs/promises";
import { registerSharedRateLimits, pruneRateLimits } from "./security/shared-rate-limit.js";
import { applyScaleFoundationMigration, SCALE_FOUNDATION_MIGRATION } from "./database/scale-foundation-migration.js";
import { createApp } from "./application.js";
import {
  EnvironmentConfigError,
  loadConfig,
  type AppConfig,
} from "./config/env.js";
import { createLogger } from "./config/logger.js";
import { createDatabasePool, pingDatabase } from "./database/pool.js";
import { applySetHomepageMigration, SET_HOMEPAGE_MIGRATION } from "./database/set-homepage-migration.js";
import { StaffGoogleAuthService } from "./modules/identity/staff-google-auth.service.js";
import { IdentityService } from "./modules/identity/identity.service.js";
import { CustomerEmailAuthService } from "./modules/identity/customer-email-auth.service.js";
import { CustomerEmailLinkService } from "./modules/identity/customer-email-link.service.js";
import { CustomerPasskeyService } from "./modules/identity/customer-passkeys.service.js";
import {
  loadSocialAuthConfig,
  SocialAuthConfigError,
  SocialAuthService,
} from "./modules/identity/social-auth.service.js";
import { CatalogService } from "./modules/catalog/catalog.service.js";
import { CatalogAssetService } from "./modules/catalog/catalog.asset.service.js";
import { CommerceService } from "./modules/commerce/commerce.service.js";
import { InfrastructureService } from "./modules/settings/infrastructure.service.js";
import { InfrastructureProviders } from "./modules/settings/infrastructure-providers.js";
import { SiteSettingsService } from "./modules/settings/site-settings.service.js";
import { DashboardStateService } from "./modules/dashboard/dashboard-state.service.js";
import { CustomerInteractionService } from "./modules/commerce/customer-interaction.service.js";
import { PlatformAdminService } from "./modules/platform/platform-admin.service.js";
import { FinanceService } from "./modules/finance/finance.service.js";
import { TrafficAnalyticsService } from "./modules/analytics/traffic-analytics.service.js";
import { OperationalAlertService } from "./modules/monitoring/operational-alert.service.js";
import { OutboxService } from "./modules/outbox/outbox.service.js";
import { runMaintenanceTasks } from "./modules/outbox/maintenance.js";
import { BirthdayMessagingService } from "./modules/outbox/birthday-messaging.service.js";
import { WaitingService } from "./modules/waiting/waiting.service.js";
import { PromotionService } from "./modules/promotions/promotion.service.js";
import { DartCardDrawService } from "./modules/loyalty/dart-card-draw.service.js";
import { SetService } from "./modules/sets/set.service.js";
import { NewsService } from "./modules/news/news.service.js";
import { SetCartService } from "./modules/sets/set-cart.service.js";
import { createEmailProvider } from "./modules/outbox/email-provider.js";
import { CustomerNotificationService } from "./modules/notifications/notification.service.js";
import { ConfiguredWebPushProvider } from "./modules/notifications/web-push-provider.js";

export interface DartRuntime {
  app: Express;
  config: AppConfig;
  database: ReturnType<typeof createDatabasePool>;
  logger: ReturnType<typeof createLogger>;
  operationalAlerts: OperationalAlertService;
}

export function createMisconfiguredApplication(): Express {
  const fallback = express();
  fallback.disable("x-powered-by");
  fallback.get("/api/v1/health/live", (_request, response) => {
    response.status(503).json({ status: "misconfigured" });
  });
  fallback.use("/api/v1", (_request, response) => {
    response.status(503).json({
      error: {
        code: "SERVICE_MISCONFIGURED",
        message: "Dart API is temporarily unavailable",
      },
    });
  });
  return fallback;
}

export function createRuntimeApplication(
  source: NodeJS.ProcessEnv = process.env,
): DartRuntime {
  const config = loadConfig(source);
  const logger = createLogger(config);
  const database = createDatabasePool(config);
  if (config.rateLimitStore === "postgres") registerSharedRateLimits(config, database, config.authPepper);
  const emailProvider = createEmailProvider(config);
  const operationalAlerts = new OperationalAlertService(
    emailProvider,
    config.monitoringAlertEmail,
    config.monitoringAlertCooldownMs ?? 300_000,
  );
  const identityService = new IdentityService(database, config);
  const customerEmailAuthService = new CustomerEmailAuthService(database, config, identityService);
  const customerEmailLinkService = new CustomerEmailLinkService(database, config);
  const customerPasskeyService = new CustomerPasskeyService(database, identityService, config);
  const socialAuthConfig = loadSocialAuthConfig(source, {
    port: config.port, corsOrigins: config.corsOrigins, authPepper: config.authPepper,
  });
  const socialAuthService = new SocialAuthService(database, identityService, socialAuthConfig);
  const staffGoogleAuthService = new StaffGoogleAuthService(database, identityService, socialAuthConfig);
  const catalogService = new CatalogService(database);
  const catalogAssetService = new CatalogAssetService(database);
  const commerceService = new CommerceService(database);
  const promotionService = new PromotionService(database);
  const dartCardDrawService = new DartCardDrawService(database);
  const setService = new SetService(database);
  const newsService = new NewsService(database);
  const setCartService = new SetCartService(database);
  const siteSettingsService = new SiteSettingsService(database);
  const dashboardStateService = new DashboardStateService(database);
  const customerInteractionService = new CustomerInteractionService(database);
  const platformAdminService = new PlatformAdminService(database);
  const financeService = new FinanceService(database);
  const trafficAnalyticsService = new TrafficAnalyticsService(database);
  const outboxService = new OutboxService(
    database,
    config,
    emailProvider,
    new ConfiguredWebPushProvider(config),
  );
  const waitingService = new WaitingService(database);
  const birthdayMessagingService = new BirthdayMessagingService(database,config.whatsappBirthdayTemplate || "");

  database.on("error", (error) => {
    logger.error({ err: error }, "Unexpected PostgreSQL pool error");
    void operationalAlerts
      .report(error, { source: "database" })
      .catch((alertError) => {
        logger.warn({ err: alertError }, "Operational monitoring alert delivery failed");
      });
  });

  const app = createApp(config, {
    ...(process.env.DIRECT_UPDATES_ENABLED === "false" ? {} : { changeFeed: new ChangeFeed(() => directListenerConnection(config)) }),
    logger,
    databasePing: () => pingDatabase(database),
    startedAt: new Date(),
    version: "0.6.2",
    identityService,
    customerEmailAuthService,
    customerEmailLinkService,
    customerPasskeyService,
    socialAuthService,
    staffGoogleAuthService,
    catalogService,
    catalogAssetService,
    commerceService,
    promotionService,
    dartCardDrawService,
    setService,
    newsService,
    setCartService,
    siteSettingsService,
    infrastructureService: new InfrastructureService(database, new InfrastructureProviders(process.env)),
    dashboardStateService,
    customerInteractionService,
    platformAdminService,
    financeService,
    trafficAnalyticsService,
    outboxService,
    whatsappWebhookPool: database,
    customerNotificationService: new CustomerNotificationService(database,config),
    adminNotificationService: new AdminNotificationService(database,config),
    birthdayMessagingService,
    maintenanceJob: () => runMaintenanceTasks([
      ["reservation_cleanup", () => catalogService.cleanupReservations()],
      ["rate_limit_pruning", async () => { if (config.rateLimitStore === "postgres") await pruneRateLimits(database); }],
      ["birthday_queue", async () => { if (outboxService.configured("whatsapp")) await birthdayMessagingService.queueToday(); }],
    ], job => logger.error({ job }, "Outbox maintenance job failed")),
    waitingService,
    operationalAlerts,
  });
  return { app, config, database, logger, operationalAlerts };
}

export let runtime: DartRuntime | null = null;
try {
  runtime = createRuntimeApplication();
} catch (error) {
  if (
    !(error instanceof EnvironmentConfigError) &&
    !(error instanceof SocialAuthConfigError)
  ) {
    throw error;
  }
  pino({ level: "error" }).error(
    { invalidFields: error.fields },
    "Dart backend environment is invalid",
  );
}

// An explicit operational release flag is used when the API database differs from Auth.
// The migration is fixed, checksummed and locked; no request/client can enable it.
if (runtime && process.env.DART_APPLY_SET_HOMEPAGE_MIGRATION) {
  const sql = await readFile(new URL(`../migrations/${SET_HOMEPAGE_MIGRATION}.sql`, import.meta.url), "utf8");
  const applied = await applySetHomepageMigration(runtime.database, sql, process.env.DART_APPLY_SET_HOMEPAGE_MIGRATION);
  runtime.logger.info({ migration: SET_HOMEPAGE_MIGRATION, applied }, "Explicit Set homepage migration verified");
}

if (runtime && process.env.DART_APPLY_SCALE_FOUNDATION_MIGRATION) {
  const sql = await readFile(new URL(`../migrations/${SCALE_FOUNDATION_MIGRATION}.sql`, import.meta.url), "utf8");
  const applied = await applyScaleFoundationMigration(runtime.database, sql, process.env.DART_APPLY_SCALE_FOUNDATION_MIGRATION);
  runtime.logger.info({ migration: SCALE_FOUNDATION_MIGRATION, applied }, "Explicit scale migration verified");
}

const app = runtime?.app ?? createMisconfiguredApplication();
export default app;
