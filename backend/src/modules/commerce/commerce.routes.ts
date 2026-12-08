import { dispatchOutbox } from "../outbox/outbox.dispatch.js";
// DART CODE GUIDE | backend/src/modules/commerce/commerce.routes.ts
// الغرض: تعريف HTTP routes: يتحقق من الإدخال والصلاحيات ثم يمرر العمل إلى الـService.
import { randomUUID } from "node:crypto";
import { normalizeEgyptianPhone } from "../../security/normalization.js";
import { Router, type Request, type Response } from "express";
import { sharedRateLimitStore } from "../../security/shared-rate-limit.js";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { blockedGovernoratesSchema, shippingCompanySchema } from "../settings/site-settings.schema.js";
import { AppError } from "../../http/app-error.js";
import type { AppConfig } from "../../config/env.js";
import { GUEST_CART_COOKIE, hashGuestCartToken, guestCartWrite } from "../../security/guest-cart-owner.js";
import {
  authenticate,
  csrfProtection,
  requireAccountType,
  requireMfa,
  requirePermission,
  requireAnyPermission,
  requireActionPermission,
} from "../../middleware/authentication.js";
import type { IdentityService } from "../identity/identity.service.js";
import type { CommerceService, OrderResponseOptions } from "./commerce.service.js";
import { fetchRoadRoute } from "./road-routing-provider.js";
import { matchesDeliveryGovernorate } from "./shipping.geography.js";
import { EGYPT_GOVERNORATES } from "./shipping.core.js";
import type { OutboxService } from "../outbox/outbox.service.js";

const reservationId = z.string().trim().min(16).max(160).regex(/^[A-Za-z0-9_-]+$/);

function orderResponseOptions(request: Request): OrderResponseOptions | undefined {
  const query = z.object({
    responseMode: z.literal("delta").optional(),
    baseVersion: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }).parse(request.query);
  if (!request.auth!.permissions.includes("orders.read")) {
    return { responseMode: "delta", baseVersion: query.baseVersion ?? 0, suppressOrders: true };
  }
  if (!query.responseMode) return undefined;
  return { responseMode: query.responseMode, baseVersion: query.baseVersion ?? 0 };
}

const cartLineSchema = z.object({
  modelId: z.string().trim().min(1).max(120),
  color: z.string().trim().min(1).max(120),
  size: z.string().trim().min(1).max(120),
  quantity: z.number().int().min(1).max(20),
});

const reserveSchema = z.object({
  reservationId,
  lines: z.array(cartLineSchema).min(1).max(20),
}).superRefine((value, context) => {
  const total = value.lines.reduce((sum, line) => sum + line.quantity, 0);
  if (total > 20) {
    context.addIssue({
      code: "custom",
      path: ["lines"],
      message: "A cart can reserve at most 20 physical items",
    });
  }
});

const orderWorkflowTargetSchema = z.enum([
  "New",
  "Accepted",
  "Preparing",
  "Ready for Dispatch",
  "Out With Representative",
  "Representative On The Way",
  "Delivered",
  "Refused",
  "Cancelled",
]);

const orderWorkflowInputSchema = z.object({
  expectedStatus: z.string().trim().min(1).max(80),
  expectedVersion: z.number().int().positive().optional(),
  target: orderWorkflowTargetSchema,
  representativeId: z.string().trim().max(160).optional(),
  shippingCompanyId: z.string().trim().max(64).optional(),
  trackingNumber: z.string().trim().max(80).optional(),
  coverageConfirmed: z.boolean().optional(),
  deliveryGroupId: z.string().trim().max(160).optional(),
  reason: z.string().trim().max(500).optional(),
  notes: z.string().trim().max(1500).optional(),
}).strict();

const bulkOrderWorkflowInputSchema = orderWorkflowInputSchema.extend({
  orderRefs: z.array(z.string().trim().min(1).max(160)).min(1).max(100),
  expectedVersions: z.record(z.string().min(1).max(160), z.number().int().positive()).optional(),
  expectedStatus: z.string().trim().min(1).max(80),
}).superRefine((value, context) => {
  if (new Set(value.orderRefs).size !== value.orderRefs.length) {
    context.addIssue({
      code: "custom",
      path: ["orderRefs"],
      message: "Order references must be unique",
    });
  }
});

const liveRoadRouteSchema = z.object({
  points: z.array(z.object({
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
  })).min(2).max(100),
});

const savedAddressSchema = z.object({
  address: z.string().trim().min(1).max(600),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  governorate: z.string().trim().min(2).max(100),
  country: z.string().trim().max(120).optional(),
  area: z.string().trim().max(160).optional(),
  street: z.string().trim().max(200).optional(),
  building: z.string().trim().max(120).optional(),
  floor: z.string().trim().max(80).optional(),
}).superRefine((address, ctx) => {
  if ((address.lat === undefined) !== (address.lng === undefined)) {
    ctx.addIssue({ code: "custom", path: ["lat"], message: "Provide both address coordinates or neither" });
  }
});

export const checkoutSchema = z.object({
  reservationId,
  contact: z.object({
    name: z.string().trim().min(2).max(160),
    phone1: z.string().trim().min(7).max(40),
    phone2: z.string().trim().max(40).optional(),
    email: z.union([z.string().trim().email().max(320), z.literal("")]).default(""),
    birthday: z.iso.date().refine(value => value >= "1900-01-01" && value <= new Date().toISOString().slice(0, 10), "Birthday must not be in the future").optional(),
  }),
  address: z.object({
    country: z.string().trim().min(2).max(120),
    governorate: z.string().trim().min(2).max(100),
    city: z.string().trim().min(1).max(100).optional(),
    coverageArea: z.string().trim().min(1).max(100).optional(),
    area: z.string().trim().min(1).max(160),
    street: z.string().trim().min(1).max(200),
    building: z.string().trim().min(1).max(120),
    floor: z.string().trim().min(1).max(80),
    latitude: z.coerce.number().finite().min(-90).max(90).transform(String).optional(),
    longitude: z.coerce.number().finite().min(-180).max(180).transform(String).optional(),
    fullAddress: z.string().trim().max(600).optional(),
    addressSource: z.enum(["map", "manual"]),
  }).superRefine((address, ctx) => {
    const hasLat = address.latitude !== undefined;
    const hasLng = address.longitude !== undefined;
    if (hasLat !== hasLng) {
      ctx.addIssue({ code: "custom", path: ["latitude"], message: "Coordinates must be provided together" });
    }
    if (address.addressSource === "map" && (!hasLat || !hasLng)) {
      ctx.addIssue({ code: "custom", path: ["latitude"], message: "Map address requires coordinates" });
    }
  }),
  deliveryNotes: z.string().trim().max(1000).optional(),
  promotionCode: z.string().trim().min(1).max(120).optional(),
  acceptPriceChanges: z.boolean().optional(),
  quoteFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  expectedTotalMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});

function guestCartOwnerHash(
  request: Request,
  response: Response,
  config: Pick<AppConfig, "authPepper" | "nodeEnv">,
  createIfMissing: boolean,
): string | null {
  let token =
    typeof request.cookies?.[GUEST_CART_COOKIE] === "string"
      ? String(request.cookies[GUEST_CART_COOKIE])
      : "";
  if (!/^[0-9a-f-]{36}$/i.test(token)) {
    if (!createIfMissing) return null;
    token = randomUUID();
    response.cookie(GUEST_CART_COOKIE, token, {
      httpOnly: true,
      secure: config.nodeEnv === "production",
      sameSite: "lax",
      path: "/api/v1",
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });
  }
  return hashGuestCartToken(token, config.authPepper);
}

export function createCommerceRouter(
  commerce: CommerceService,
  identity: IdentityService,
  config: Pick<AppConfig, "sessionCookieName" | "authPepper" | "nodeEnv">,
  outbox?: OutboxService,
): Router {
  const router = Router();
  const signedIn = authenticate(identity, config);
  const csrf = csrfProtection(config);

  router.get("/leaderboard", async (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.status(200).json(await commerce.publicLeaderboard());
  });

  router.get(
    "/me/promotions/validate",
    signedIn,
    requireAccountType("customer"),
    async (request, response) => {
      const code = z.string().trim().min(1).max(120).parse(request.query.code);
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(
        await commerce.validatePromotionCode(request.auth!.userId, code),
      );
    },
  );

  router.put(
    "/me/preferences/address",
    signedIn,
    csrf,
    requireAccountType("customer"),
    async (request, response) => {
      const address = savedAddressSchema.parse(request.body);
      response.status(200).json({
        savedAddress: await commerce.saveCustomerAddress(
          request.auth!.userId,
          address,
          String(request.id),
        ),
      });
    },
  );

  router.delete(
    "/me/preferences/address",
    signedIn,
    csrf,
    requireAccountType("customer"),
    async (request, response) => {
      await commerce.saveCustomerAddress(
        request.auth!.userId,
        null,
        String(request.id),
      );
      response.status(204).end();
    },
  );

  router.get(
    "/me/catalog/pricing-preview",
    signedIn,
    requireAccountType("customer"),
    rateLimit({ store: sharedRateLimitStore(config, "commerce-catalog-pricing"), windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false }),
    async (request, response) => {
      const raw = z.string().trim().max(12_000).optional().parse(request.query.modelIds) || "";
      const modelIds = [...new Set(raw.split(",").map(value => value.trim()).filter(Boolean))];
      if (modelIds.length > 120 || modelIds.some(value => value.length > 120)) throw new AppError(400, "CATALOG_PRICE_PREVIEW_LIMIT", "Request up to 120 product models at a time");
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(await commerce.customerCatalogPricePreview(request.auth!.userId, modelIds));
    },
  );

  router.get(
    "/me/cart",
    signedIn,
    requireAccountType("customer"),
    async (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(await commerce.customerCart(request.auth!.userId));
    },
  );

  router.get(
    "/me/cart/quote", signedIn, requireAccountType("customer"),
    async (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(await commerce.customerCartQuote(
        request.auth!.userId, reservationId.parse(request.query.reservationId),
        z.string().trim().min(1).max(120).optional().parse(request.query.promotionCode),
        guestCartOwnerHash(request, response, config, false) ?? undefined,
      ));
    },
  );

  router.post(
    "/me/cart/claim",
    signedIn,
    csrf,
    requireAccountType("customer"),
    async (request, response) => {
      const body = z.object({ reservationId, replaceReservationId: reservationId.optional(), replaceCartVersion: z.string().max(120).optional() }).strict().parse(request.body);
      const result = await commerce.claimGuestCart(
        body.reservationId,
        request.auth!.userId,
        guestCartOwnerHash(request, response, config, false) ?? undefined,
        body.replaceReservationId,
        body.replaceCartVersion,
      );
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(result);
    },
  );

  router.put(
    "/me/cart/reservation",
    signedIn,
    csrf,
    requireAccountType("customer"),
    async (request, response) => {
      const body = reserveSchema.parse(request.body);
      const result = await commerce.reserveCart(
        body.reservationId,
        body.lines,
        request.auth!.userId,
        guestCartOwnerHash(request, response, config, true) ?? undefined,
      );
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(result);
    },
  );

  router.delete(
    "/me/cart/reservation",
    signedIn,
    csrf,
    requireAccountType("customer"),
    async (request, response) => {
      await commerce.releaseCustomerCart(request.auth!.userId);
      response.status(204).end();
    },
  );

  router.post(
    "/admin/items/:itemId/release-cart",
    signedIn, csrf, requireAccountType("staff"), requireMfa,
    requireAnyPermission("inventory.manage", "catalog.manage", "catalog.edit"),
    async (request, response) => {
      const itemId = z.string().trim().min(1).max(160).parse(request.params.itemId);
      const body = z.object({
        expectedVersion: z.number().int().positive().safe(),
        reservationId,
      }).strict().parse(request.body);
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(await commerce.adminReleaseCartItem(
        request.auth!.userId, itemId, body.expectedVersion, body.reservationId, String(request.id),
      ));
    },
  );

  // Cookie-owned guest carts use the same physical reservations as signed-in carts.
  router.put("/cart/reservation", guestCartWrite, rateLimit({ store: sharedRateLimitStore(config, "commerce-1"), windowMs: 600000, limit: 40, standardHeaders: "draft-8", legacyHeaders: false }), async (request, response) => {
    const body = reserveSchema.parse(request.body);
    const ownerHash = guestCartOwnerHash(request, response, config, true);
    if (!ownerHash) {
      throw new Error("Unable to establish guest cart ownership");
    }
    const result = await commerce.reserveCart(
      body.reservationId,
      body.lines,
      undefined,
      ownerHash,
    );
    response.setHeader("Cache-Control", "no-store");
    response.status(200).json(result);
  });

  router.get("/cart/reservation", rateLimit({ store: sharedRateLimitStore(config, "commerce-guest-recovery"), windowMs: 600000, limit: 80, standardHeaders: "draft-8", legacyHeaders: false }), async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const ownerHash = guestCartOwnerHash(request, response, config, false);
    response.status(200).json(ownerHash ? await commerce.guestCartForOwner(ownerHash) : { cart: null });
  });

  router.get(
    "/cart/reservation/:reservationId",
    rateLimit({ store: sharedRateLimitStore(config, "commerce-2"), windowMs: 600000, limit: 80, standardHeaders: "draft-8", legacyHeaders: false }),
    async (request, response) => {
      const id = reservationId.parse(request.params.reservationId);
      const ownerHash = guestCartOwnerHash(request, response, config, true);
      if (!ownerHash) {
        response.status(200).json({ cart: null });
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(await commerce.guestCart(id, ownerHash));
    },
  );

  router.delete("/cart/reservation/:reservationId", guestCartWrite, rateLimit({ store: sharedRateLimitStore(config, "commerce-3"), windowMs: 600000, limit: 40, standardHeaders: "draft-8", legacyHeaders: false }), async (request, response) => {
    const id = reservationId.parse(request.params.reservationId);
    const ownerHash = guestCartOwnerHash(request, response, config, false);
    if (ownerHash) await commerce.releaseCart(id, ownerHash);
    response.status(204).end();
  });


  // Read-only geometry validation for an explicitly selected pin, independent
  // of geocoding providers. Checkout/pickup still revalidate their full policy.
  router.post("/shipping/validate-point", rateLimit({ store: sharedRateLimitStore(config, "address-geography"),
    windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false }), (request,response)=>{
    const point = z.object({
      governorate: z.enum(EGYPT_GOVERNORATES),
      latitude: z.number().finite().min(-90).max(90),
      longitude: z.number().finite().min(-180).max(180),
    }).strict().parse(request.body);
    response.setHeader("Cache-Control","private,no-store");
    response.status(200).json({ valid: matchesDeliveryGovernorate(point.governorate,point.latitude,point.longitude) });
  });
  router.get("/shipping/checkout-coverage",async(_request,response)=>{
    response.setHeader("Cache-Control","private,no-store");
    response.status(200).json(await commerce.publicShippingCoverage());
  });
  router.get("/shipping/coverage-catalog",async(_request,response)=>{
    response.setHeader("Cache-Control","public, max-age=3600");
    response.status(200).json(commerce.shippingCoverageCatalog());
  });
  router.get("/admin/shipping/companies",signedIn,requireAccountType("staff"),requireMfa,
    requireAnyPermission("orders.read","orders.manage","settings.manage"),
    async(_request,response)=>{response.setHeader("Cache-Control","no-store");
      response.status(200).json(await commerce.shippingCompanies());});
  router.put("/admin/shipping/companies",signedIn,csrf,requireAccountType("staff"),requireMfa,
    requirePermission("settings.manage"),
    async(request,response)=>{
      const input=z.object({expectedVersion:z.number().int().positive(),
        companies:z.array(shippingCompanySchema).max(50),blockedGovernorates:blockedGovernoratesSchema.optional()}).strict().parse(request.body);
      response.status(200).json(await commerce.saveShippingCompanies(
        request.auth!.userId,input.expectedVersion,input.companies,String(request.id),input.blockedGovernorates));
    });
  router.patch("/admin/orders/:orderRef/shipment-return",signedIn,csrf,requireAccountType("staff"),requireMfa,
    requirePermission("orders.manage"),async(request,response)=>{
      const body=z.object({expectedVersion:z.number().int().positive(),reason:z.string().trim().min(3).max(500)}).strict().parse(request.body);
      const orderRef=z.string().trim().min(1).max(160).parse(request.params.orderRef);
      response.status(200).json(await commerce.externalShipmentReturned(request.auth!.userId,
        orderRef,body.expectedVersion,body.reason,String(request.id)));
    });
  router.patch("/admin/orders/:orderRef/shipment",signedIn,csrf,requireAccountType("staff"),requireMfa,
    requirePermission("orders.manage"),
    async(request,response)=>{
      const input=z.object({expectedVersion:z.number().int().positive(),
        companyId:z.string().regex(/^[a-z0-9_-]{2,64}$/),
        trackingNumber:z.string().trim().min(2).max(80),coverageConfirmed:z.boolean().optional()}).strict().parse(request.body);
      const orderRef=z.string().trim().min(1).max(160).parse(request.params.orderRef);
      response.status(200).json(await commerce.correctOrderShipment(request.auth!.userId,orderRef,
        input.expectedVersion,input.companyId,input.trackingNumber,String(request.id),input.coverageConfirmed));
    });
  router.post(
    "/admin/orders/:orderRef/workflow",
    signedIn,
    csrf,
    requireAccountType("staff"),
    requireMfa,
    requireAnyPermission("orders.manage", "orders.bulk_manage"),
    async (request, response) => {
      const orderRef = z.string().trim().min(1).max(160).parse(request.params.orderRef);
      const body = orderWorkflowInputSchema.parse(request.body);
      response.status(200).json(
        await commerce.adminOrderWorkflowAction(
          request.auth!.userId,
          orderRef,
          body,
          String(request.id),
          true,
          orderResponseOptions(request),
        ),
      );
      await dispatchOutbox(outbox, 5);
    },
  );

  router.post(
    "/admin/orders/bulk-workflow",
    signedIn,
    csrf,
    requireAccountType("staff"),
    requireMfa,
    requirePermission("orders.bulk_manage"),
    async (request, response) => {
      const body = bulkOrderWorkflowInputSchema.parse(request.body);
      response.status(200).json(
        await commerce.adminBulkOrderWorkflowAction(
          request.auth!.userId,
          body,
          String(request.id),
          orderResponseOptions(request),
        ),
      );
      await dispatchOutbox(outbox, 10);
    },
  );

  router.post(
    "/admin/orders/:orderRef/cod-verification",
    signedIn,
    csrf,
    requireAccountType("staff"),
    requireMfa,
    requirePermission("orders.verify_cod"),
    async (request, response) => {
      const orderRef = z.string().trim().min(1).max(160).parse(request.params.orderRef);
      const body = z.object({
        expectedVersion: z.number().int().positive(),
        decision: z.enum(["verify", "fail"]),
        reason: z.string().trim().min(3).max(500),
      }).parse(request.body);
      response.status(200).json(
        await commerce.adminCodVerificationAction(
          request.auth!.userId,
          orderRef,
          body,
          String(request.id),
          orderResponseOptions(request),
        ),
      );
    },
  );

  router.post(
    "/admin/orders/:orderRef/state",
    signedIn,
    csrf,
    requireAccountType("staff"),
    requireMfa,
    requireActionPermission("action", {
      archive: ["orders.manage", "orders.archive"],
      restore: ["orders.manage", "orders.archive"],
      delete: ["orders.manage", "orders.delete"],
    }),
    async (request, response) => {
      const orderRef = z.string().trim().min(1).max(160).parse(request.params.orderRef);
      const body = z.object({
        action: z.enum(["archive", "restore", "delete"]),
      }).parse(request.body);
      response.status(200).json(
        await commerce.adminOrderStateAction(
          request.auth!.userId,
          orderRef,
          body.action,
          String(request.id),
          orderResponseOptions(request),
        ),
      );
    },
  );

  router.post(
    "/admin/returns/manual",
    signedIn,
    csrf,
    requireAccountType("staff"),
    requireMfa,
    requireAnyPermission("returns.manage", "returns.create_manual"),
    async (request, response) => {
      const body = z.object({
        existingReturnId: z.string().trim().min(1).max(120).optional(),
        expectedUpdatedAt: z.string().trim().min(1).max(64).optional(),
        itemCode: z.string().trim().min(1).max(120),
        reason: z.string().trim().min(1).max(500),
        condition: z.enum(["Good", "Bad"]),
        refundAmount: z.number().min(0).max(10_000_000),
        clientName: z.string().trim().max(160).optional(),
        phone1: z.string().trim().max(40).optional(),
        phone2: z.string().trim().max(40).optional(),
        email: z.string().trim().email().max(320).optional(),
      }).refine((value) => !value.existingReturnId || Boolean(value.expectedUpdatedAt), {
        message: "Reload the return before editing it", path: ["expectedUpdatedAt"],
      }).parse(request.body);
      response.status(200).json({
        return: await commerce.adminManualReturn(
          request.auth!.userId,
          body,
          String(request.id),
        ),
      });
    },
  );

  router.post(
    "/admin/returns/:returnRef/action",
    signedIn,
    csrf,
    requireAccountType("staff"),
    requireMfa,
    requireActionPermission("action", {
      approve: ["returns.manage", "returns.review"],
      reject: ["returns.manage", "returns.review"],
      assign: ["returns.manage", "returns.assign"],
      inspect: ["returns.manage", "returns.inspect"],
      back: ["returns.manage"],
    }),
    async (request, response) => {
      const returnRef = z.string().trim().min(2).max(120).parse(request.params.returnRef);
      const body = z.object({
        action: z.enum(["approve", "reject", "assign", "inspect", "back"]),
        replacementItemCode: z.string().trim().min(1).max(120).optional(),
        reason: z.string().trim().min(3).max(500).optional(),
        representativeId: z.string().trim().min(1).max(120).optional(),
        condition: z.enum(["Good", "Damaged"]).optional(),
      }).parse(request.body);
      response.status(200).json({
        return: await commerce.adminReturnAction(
          request.auth!.userId,
          returnRef,
          body,
          String(request.id),
        ),
      });
    },
  );

  router.post(
    "/admin/orders",
    signedIn,
    csrf,
    requireAccountType("staff"),
    requireMfa,
    requireAnyPermission("orders.manage", "orders.create"),
    async (request, response) => {
      const body = z.object({
        clientId: z.string().trim().max(120).optional(),
        clientName: z.string().trim().min(2).max(160),
        phone1: z.string().trim().min(7).max(40),
        phone2: z.string().trim().max(40).optional(),
        email: z.string().trim().max(320).optional(),
        paymentMethod: z.string().trim().min(1).max(80).optional(),
        paymentStatus: z.enum(["Unpaid","Partially Paid","Paid","Refunded","Partially Refunded","Void"]).optional(),
        amountPaid: z.number().min(0).optional(),
        amountRefunded: z.number().min(0).optional(),
        orderSource: z.string().trim().max(80).optional(),
        deliveryNotes: z.string().trim().max(1000).optional(),
        itemCodes: z.array(z.string().trim().min(1).max(120)).min(1).max(50),
        collectionMode: z.enum(["Recipient","Third Party"]).optional(),
        payerName: z.string().trim().min(2).max(160).optional(),
        payerPhone: z.string().trim().min(7).max(40).optional(),
        discountPercent: z.number().min(0).max(100).optional(),
        country: z.string().trim().max(120).optional(),
        governorate: z.string().trim().max(120).optional(),
        area: z.string().trim().max(160).optional(),
        street: z.string().trim().max(200).optional(),
        building: z.string().trim().max(120).optional(),
        floor: z.string().trim().max(80).optional(),
        latitude: z.string().trim().max(80).optional(),
        longitude: z.string().trim().max(80).optional(),
        fullAddress: z.string().trim().max(600).optional(),
      }).parse(request.body);
      response.status(201).json(
        await commerce.createAdminOrder(
          request.auth!.userId,
          body,
          String(request.id),
          orderResponseOptions(request),
        ),
      );
      await dispatchOutbox(outbox, 5);
    },
  );

  router.patch(
    "/admin/orders/:orderRef",
    signedIn,
    csrf,
    requireAccountType("staff"),
    requireMfa,
    requireAnyPermission("orders.manage", "orders.edit"),
    async (request, response) => {
      const orderRef = z.string().trim().min(1).max(120).parse(request.params.orderRef);
      const body = z.object({
        expectedVersion: z.number().int().min(1),
        clientId: z.string().trim().max(120).optional(),
        clientName: z.string().trim().min(2).max(160),
        phone1: z.string().trim().min(7).max(40),
        phone2: z.string().trim().max(40).optional(),
        email: z.string().trim().max(320).optional(),
        paymentMethod: z.string().trim().min(1).max(80).optional(),
        paymentStatus: z.enum(["Unpaid","Partially Paid","Paid","Refunded","Partially Refunded","Void"]).optional(),
        amountPaid: z.number().min(0).optional(),
        amountRefunded: z.number().min(0).optional(),
        orderSource: z.string().trim().max(80).optional(),
        deliveryNotes: z.string().trim().max(1000).optional(),
        itemCodes: z.array(z.string().trim().min(1).max(120)).min(1).max(50),
        collectionMode: z.enum(["Recipient","Third Party"]).optional(),
        payerName: z.string().trim().min(2).max(160).optional(),
        payerPhone: z.string().trim().min(7).max(40).optional(),
        discountPercent: z.number().min(0).max(100).optional(),
        country: z.string().trim().max(120).optional(),
        governorate: z.string().trim().max(120).optional(),
        area: z.string().trim().max(160).optional(),
        street: z.string().trim().max(200).optional(),
        building: z.string().trim().max(120).optional(),
        floor: z.string().trim().max(80).optional(),
        latitude: z.string().trim().max(80).optional(),
        longitude: z.string().trim().max(80).optional(),
        fullAddress: z.string().trim().max(600).optional(),
      }).parse(request.body);
      response.status(200).json(
        await commerce.updateAdminOrder(
          request.auth!.userId,
          orderRef,
          body,
          String(request.id),
          orderResponseOptions(request),
        ),
      );
    },
  );

  router.get(
    "/admin/orders-version",
    signedIn,
    requireAccountType("staff"),
    requireMfa,
    requirePermission("orders.read"),
    async (_request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json({ version: await commerce.adminOrdersVersion() });
    },
  );

  router.get(
    "/admin/orders-state",
    signedIn,
    requireAccountType("staff"),
    requireMfa,
    requirePermission("orders.read"),
    async (_request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(await commerce.adminOrders());
    },
  );

  router.put(
    "/admin/orders-state",
    signedIn,
    csrf,
    requireAccountType("staff"),
    requireMfa,
    requireAnyPermission("orders.manage", "orders.bulk_manage"),
    async (_request, response) => {
      response.setHeader("Allow", "GET");
      throw new AppError(
        405,
        "ORDER_COMMAND_REQUIRED",
        "Use the order create, edit, workflow or archive command; order snapshots are read-only",
      );
    },
  );

  router.get(
    "/admin/live-operations",
    signedIn,
    requireAccountType("staff"),
    requireMfa,
    requireAnyPermission("live_map.read", "orders.read"),
    async (_request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(await commerce.adminLiveOperations());
    },
  );

  router.post(
    "/admin/live-operations/route",
    rateLimit({ store: sharedRateLimitStore(config, "commerce-4"), windowMs: 60000, limit: 120, standardHeaders: "draft-8", legacyHeaders: false }),
    signedIn,
    csrf,
    requireAccountType("staff"),
    requireMfa,
    requireAnyPermission("live_map.read", "orders.read"),
    async (request, response) => {
      const body = liveRoadRouteSchema.parse(request.body);
      try {
        response.setHeader("Cache-Control", "private, max-age=5");
        response.status(200).json(await fetchRoadRoute(body.points, `staff:${request.auth!.userId}`));
      } catch {
        response.status(503).json({
          error: {
            code: "ROUTING_PROVIDER_UNAVAILABLE",
            message: "Route Provider Unavailable",
          },
        });
      }
    },
  );

  router.post(
    "/admin/live-operations/orders/:orderRef/state",
    signedIn,
    csrf,
    requireAccountType("staff"),
    requireMfa,
    requireAnyPermission("live_map.manage", "orders.manage"),
    async (request, response) => {
      const orderRef = z.string().trim().min(1).max(160).parse(request.params.orderRef);
      const body = z.object({
        state: z.enum(["current", "upcoming", "waiting", "problem"]),
        note: z.string().trim().max(500).optional(),
      }).parse(request.body);
      await commerce.adminLiveRouteState(
        request.auth!.userId,
        orderRef,
        body.state,
        body.note || "",
        String(request.id),
      );
      response.status(200).json(await commerce.adminLiveOperations());
    },
  );

  router.post(
    "/admin/live-operations/representatives/:representativeId/reorder",
    signedIn,
    csrf,
    requireAccountType("staff"),
    requireMfa,
    requireAnyPermission("live_map.manage", "orders.manage"),
    async (request, response) => {
      const representativeId = z.uuid().parse(request.params.representativeId);
      const body = z.object({
        orderCodes: z.array(z.string().trim().min(1).max(160)).min(1).max(100),
      }).parse(request.body);
      await commerce.reorderLiveRoute(
        request.auth!.userId,
        representativeId,
        body.orderCodes,
        String(request.id),
      );
      response.status(200).json(await commerce.adminLiveOperations());
    },
  );

  router.get("/me/tracking/orders/:orderRef/route", signedIn, requireAccountType("customer"), async (request, response) => {
    response.setHeader("Cache-Control", "private, no-store");
    const orderRef = z.string().trim().min(1).max(120).parse(request.params.orderRef);
    response.status(200).json(await commerce.customerRoadRoute(request.auth!.userId, orderRef));
  });

  router.get(
    "/me/tracking/live",
    rateLimit({ store: sharedRateLimitStore(config, "commerce-5"), windowMs: 60000, limit: 120, standardHeaders: "draft-8", legacyHeaders: false }),
    signedIn,
    requireAccountType("customer"),
    async (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(
        await commerce.customerLiveTracking(request.auth!.userId),
      );
    },
  );

  router.get(
    "/me/commerce",
    signedIn,
    requireAccountType("customer"),
    async (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(await commerce.customerSnapshot(request.auth!.userId));
    },
  );

  router.get(
    "/representatives/work",
    signedIn,
    requireAccountType("representative"),
    async (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(await commerce.representativeWork(request.auth!.userId));
    },
  );

  router.put(
    "/representatives/location",
    signedIn,
    csrf,
    requireAccountType("representative"),
    rateLimit({ store: sharedRateLimitStore(config, "commerce-6"), windowMs: 60000, limit: 30,
      keyGenerator: request => request.auth!.userId, standardHeaders: "draft-8", legacyHeaders: false }),
    async (request, response) => {
      const body = z.object({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        accuracyMeters: z.number().min(0).max(5000).nullable().optional(),
        sampledAt: z.iso.datetime().optional(),
      }).parse(request.body);
      response.status(200).json(
        await commerce.updateRepresentativeLocation(
          request.auth!.userId,
          body.latitude,
          body.longitude,
          body.accuracyMeters ?? null,
          body.sampledAt,
        ),
      );
    },
  );

  router.post(
    "/representatives/orders/:orderCode/action",
    rateLimit({ store: sharedRateLimitStore(config, "commerce-7"), windowMs: 60000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false }),
    signedIn,
    csrf,
    requireAccountType("representative"),
    async (request, response) => {
      const orderCode = z.string().trim().min(2).max(120).parse(request.params.orderCode);
      const body = z.object({
        action: z.enum(["start", "cancel", "delivered", "waiting", "problem"]),
      }).parse(request.body);
      const order = await commerce.representativeOrderAction(
          request.auth!.userId,
          orderCode,
          body.action,
        );
      await dispatchOutbox(outbox, 10);
      response.status(200).json({ order });
    },
  );

  router.post(
    "/representatives/returns/:returnRef/action",
    rateLimit({ store: sharedRateLimitStore(config, "commerce-8"), windowMs: 60000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false }),
    signedIn,
    csrf,
    requireAccountType("representative"),
    async (request, response) => {
      const returnRef = z.string().trim().min(2).max(120).parse(request.params.returnRef);
      const body = z.object({
        action: z.enum(["start", "cancel", "complete"]),
      }).parse(request.body);
      const result = await commerce.representativeReturnAction(
          request.auth!.userId,
          returnRef,
          body.action,
        );
      await dispatchOutbox(outbox, 10);
      response.status(200).json({ return: result });
    },
  );

  router.get("/cart/quote", rateLimit({ store: sharedRateLimitStore(config, "guest-cart-quote"),
    windowMs: 600000, limit: 100, standardHeaders: "draft-8", legacyHeaders: false }), async (request, response) => {
    response.setHeader("Cache-Control", "private,no-store");
    const owner = guestCartOwnerHash(request, response, config, false);
    if (!owner) throw new AppError(403, "RESERVATION_OWNERSHIP_INVALID", "Reload your cart and try again");
    response.status(200).json(await commerce.customerCartQuote(null,
      reservationId.parse(request.query.reservationId),
      z.string().trim().min(1).max(120).optional().parse(request.query.promotionCode), owner));
  });

  router.post("/guest/orders", guestCartWrite, rateLimit({ store: sharedRateLimitStore(config, "guest-checkout"),
    windowMs: 600000, limit: 15, standardHeaders: "draft-8", legacyHeaders: false }), async (request, response) => {
    const body = checkoutSchema.extend({ contact: checkoutSchema.shape.contact.extend({
      name: z.string().trim().min(3).max(120),
      phone1: z.string().trim().refine(value => { try { normalizeEgyptianPhone(value); return true; } catch { return false; } }, "Enter a valid Egyptian phone number"),
      phone2: z.string().trim().refine(value => { if (!value) return true; try { normalizeEgyptianPhone(value); return true; } catch { return false; } }, "Enter a valid Egyptian phone number").optional(),
      email: z.string().trim().email().max(254),
      birthday: checkoutSchema.shape.contact.shape.birthday,
    }) }).parse(request.body);
    const owner = guestCartOwnerHash(request, response, config, false);
    if (!owner) throw new AppError(403, "RESERVATION_OWNERSHIP_INVALID", "Reload your cart and try again");
    const key = z.string().trim().min(16).max(128).regex(/^[A-Za-z0-9:_-]+$/).parse(request.get("Idempotency-Key"));
    const result = await commerce.checkout(null, body, String(request.id), owner, key);
    await dispatchOutbox(outbox, 10);
    response.setHeader("Cache-Control", "private,no-store");
    response.status(201).json({ order: result });
  });

  router.post(
    "/orders",
    signedIn,
    csrf,
    requireAccountType("customer"),
    async (request, response) => {
      const body = checkoutSchema.parse(request.body);
      const idempotencyKey = z.string()
        .trim()
        .min(16)
        .max(128)
        .regex(/^[A-Za-z0-9:_-]+$/)
        .parse(request.get("Idempotency-Key"));
      const result = await commerce.checkout(
        request.auth!.userId,
        body,
        String(request.id),
        guestCartOwnerHash(request, response, config, false) ?? undefined,
        idempotencyKey,
      );
      await dispatchOutbox(outbox, 10);
      response.status(201).json({ order: result });
    },
  );

  return router;
}
