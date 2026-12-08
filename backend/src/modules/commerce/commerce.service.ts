import { resolveCustomerReference, upsertCustomerRecord, guestCheckoutCustomer } from "../identity/customer-record.js";
// DART CODE GUIDE | backend/src/modules/commerce/commerce.service.ts
import { thirdPartyDetails, type ThirdPartyInput } from "./third-party-payment.js";
// الغرض: منطق أعمال خادمي؛ ينفذ القواعد ويقرأ/يكتب PostgreSQL بدل الثقة في المتصفح.
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { releaseAdminCartItem } from "./commerce.cart-release.js";
import { allocateFixedSaving, allocateGiftSaving, quantityReturnRefund } from "../promotions/quantity-offer.js";
import { PromotionService } from "../promotions/promotion.service.js";
import { awardPurchaseGoalCard, cardGoalProgress } from "../loyalty/card-purchase-goal.js";
import { activeManualDiscount, allocateManualDiscount, consumeManualDiscount } from "../promotions/customer-manual-discount.js";
import { allocateCodeDiscount, codeAllowsLine, DiscountCodeService } from "../promotions/discount-code.js";
import { AppError } from "../../http/app-error.js";
import { readRelationalDashboardDomain } from "../dashboard/relational-domain.store.js";
import {
  evaluateCodRisk,
  resolveCodRiskPolicy,
  type CodRiskLevel,
  type CodVerificationStatus,
} from "./cod-risk.js";
import type {
  CartLineInput,
  OrderResponseOptions,
  AdminOrdersState,
  AdminOrdersScope,
  CartReservationLine,
  CheckoutInput,
  LockedItem,
} from "./commerce.types.js";
import { distanceKm } from "./commerce.routing.js";
import {
  finalModelPriceMinor,
  resolveItemDiscount,
  detectCartPriceChanges,
  campaignAppliesToItem,
  orderBenefit,
  customerOrderView,
  shippingFeeMinor,
} from "./commerce.pricing.js";
import {
  cairoDateKey,
  birthdayWindow,
  promotionPercentage,
  promotionDateActive,
  promotionTargetsCustomer,
  flexibleDateExpiry,
} from "./commerce.rewards.js";
import {
  readPublicLeaderboard,
  readCustomerLiveTracking,
  readCustomerRoadRoute,
  readCustomerSnapshot,
} from "./commerce.customer-queries.js";
import {
  readAdminLiveOperations,
  readRepresentativeWork,
} from "./commerce.operations-queries.js";
import { readAdminOrdersVersion, readAdminOrders } from "./commerce.order-queries.js";
import { assertExchangeableSale, returnMatchesSale } from "./commerce.returns.js";
import { isDartCardEnabled } from "../settings/dart-card-switch.js";
import { snapshotReturnPeriods } from "./return-window.js";
import { queueOrderConfirmation, queueOrderDispatch, type OrderWhatsAppReply } from "./commerce.whatsapp.js";
import { normalizeEgyptianPhone } from "../../security/normalization.js";
import { EGYPT_COVERAGE_CATALOG, validateCompanyCoverage } from "./shipping.coverage.js";
import { checkoutEligibleCompanies, checkoutShippingRegions, isInsideEgyptEnvelope, type CheckoutShippingCompany } from "./shipping.checkout.js";
import { matchesDeliveryGovernorate } from "./shipping.geography.js";
import { DART_CARRIER, dispatchShipment, validTrackingPortal,
  type ShippingCompany, type DispatchedShipment } from "./shipping.core.js";
import { validateDispatchAssignment, type DispatchAssignment } from "./commerce.dispatch.js";
import { queueOrderNotifications } from "./commerce.notifications.js";

// Keep imports used by existing routers, Set workflows and tests compatible.
export type {
  CartLineInput,
  OrderResponseOptions,
  CartReservationLine,
  CheckoutInput,
} from "./commerce.types.js";
export { adaptiveSuggestedStopOrder } from "./commerce.routing.js";
export { resolveItemDiscount, detectCartPriceChanges } from "./commerce.pricing.js";

function normalized(value: string): string {
  return String(value || "").trim();
}

async function customerPurchaseStats(
  client: PoolClient,
  customerUserId: string,
): Promise<{ deliveredOrders: number; deliveredItems: number }> {
  const result = await client.query<{
    delivered_orders: string;
    delivered_items: string;
  }>(
    `SELECT
       count(DISTINCT o.id)::text AS delivered_orders,
       count(oi.id)::text AS delivered_items
       FROM orders o
       LEFT JOIN order_items oi ON oi.order_id=o.id
      WHERE o.customer_user_id=$1
        AND o.status='Delivered'
        AND NOT o.is_deleted`,
    [customerUserId],
  );
  return {
    deliveredOrders: Number(result.rows[0]?.delivered_orders || 0),
    deliveredItems: Number(result.rows[0]?.delivered_items || 0),
  };
}

export class CommerceService {
  public constructor(private readonly pool: Pool) {}

  public shippingCoverageCatalog() { return { governorates: EGYPT_COVERAGE_CATALOG }; }

  public async publicShippingCoverage() {
    const settings=await this.pool.query<{data:Record<string,unknown>}>("SELECT data FROM site_settings WHERE id='main'");
    const raw=settings.rows[0]?.data?.shippingCompanies;
    const companies=(Array.isArray(raw)?raw:[]) as CheckoutShippingCompany[];
    return {
      governorates: checkoutShippingRegions(companies, (settings.rows[0]?.data?.blockedGovernorates || []) as string[]),
      companies: companies.filter(c=>c.active===true&&c.checkoutEnabled===true&&c.coverage)
        .map(({id,name,governorates,coverage})=>({id,name,governorates,coverage})),
    };
  }

  public async shippingCompanies(): Promise<{version:number;companies:ShippingCompany[];blockedGovernorates:string[]}> {
    const rows=await this.pool.query<{version:string;data:Record<string,unknown>}>(
      "SELECT version::text,data FROM site_settings WHERE id='main'");
    const raw=rows.rows[0]?.data?.shippingCompanies;
    const companies=Array.isArray(raw)?raw as ShippingCompany[]:[];
    return {version:Number(rows.rows[0]?.version||1),companies:[DART_CARRIER,...companies],
      blockedGovernorates:(rows.rows[0]?.data?.blockedGovernorates || []) as string[]};
  }

  public async saveShippingCompanies(actorId:string,expectedVersion:number,
      companies:ShippingCompany[],requestId:string,blockedGovernorates?:string[]):Promise<{version:number;companies:ShippingCompany[];blockedGovernorates:string[]}>{
    const ids=companies.map(company=>company.id);
    if(ids.includes("dart") || new Set(ids).size!==ids.length)
      throw new AppError(422,"SHIPPING_COMPANY_DUPLICATE","Shipping company IDs must be unique, and Dart cannot be modified");
    for(const company of companies){
      try {
        validTrackingPortal(company.trackingUrl);
        validateCompanyCoverage(company);
        if(company.checkoutEnabled === true && !company.coverage) {
          throw new Error("Choose structured coverage before enabling this carrier at checkout.");
        }
      } catch (error) {
        throw new AppError(422,"SHIPPING_COMPANY_COVERAGE",
          error instanceof Error ? error.message : "Invalid shipping coverage");
      }
    }
    const client=await this.pool.connect();
    try{
      await client.query("BEGIN");
      const existing=await client.query<{version:string;data:Record<string,unknown>}>(
        "SELECT version::text,data FROM site_settings WHERE id='main' FOR UPDATE");
      const current=Number(existing.rows[0]?.version||1);
      if(expectedVersion!==current)
        throw new AppError(409,"SETTINGS_VERSION_CONFLICT","Shipping settings changed; refresh and retry");
      const changed=await client.query<{version:string}>(
        `UPDATE site_settings SET data=jsonb_set(CASE WHEN $3::jsonb IS NULL THEN COALESCE(data,'{}'::jsonb)
             ELSE jsonb_set(COALESCE(data,'{}'::jsonb),'{blockedGovernorates}',$3::jsonb,true) END,
             '{shippingCompanies}',$1::jsonb,true),
           version=version+1,updated_by=$2,updated_at=now()
         WHERE id='main' RETURNING version::text`,[JSON.stringify(companies),actorId,blockedGovernorates ? JSON.stringify(blockedGovernorates) : null]);
      await client.query(
        `INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,request_id,metadata)
         VALUES('staff',$1,'SHIPPING_COMPANIES_UPDATED','site_settings','main',$2,$3::jsonb)`,
        [actorId,requestId,JSON.stringify({companyIds:ids,previousVersion:current,
          previousBlockedGovernorates:existing.rows[0]?.data?.blockedGovernorates || [],
          blockedGovernorates:blockedGovernorates || existing.rows[0]?.data?.blockedGovernorates || []})]);
      await client.query("COMMIT");
      return {version:Number(changed.rows[0]?.version||current+1),companies:[DART_CARRIER,...companies],
        blockedGovernorates:blockedGovernorates || (existing.rows[0]?.data?.blockedGovernorates || []) as string[]};
    }catch(error){await client.query("ROLLBACK").catch(()=>undefined);throw error;}
    finally{client.release();}
  }

  // Corrections are restricted by the database's Owner flag, not browser-side roles.
  public async externalShipmentReturned(actorId:string,orderRef:string,expectedVersion:number,
    reason:string,requestId:string):Promise<AdminOrdersState>{
    const client=await this.pool.connect();
    let resultId="",customerId:string|null=null,version=0;
    try{
      await client.query("BEGIN");
      const result=await client.query<{id:string;version:string;status:string;customer_user_id:string|null;legacy:Record<string,unknown>|null}>(
        `SELECT id::text,version::text,status,customer_user_id::text,legacy
           FROM orders WHERE id::text=$1 OR order_code=$1 LIMIT 1 FOR UPDATE`,[orderRef]);
      const order=result.rows[0];
      if(!order)throw new AppError(404,"ORDER_NOT_FOUND","Order not found");
      if(Number(order.version)!==expectedVersion)throw new AppError(409,"ORDER_STATE_STALE","Refresh the order and retry");
      const shipment=order.legacy?.deliveryShipment as DispatchedShipment|undefined;
      if(order.status!=="Out With Representative"||shipment?.type!=="external"||shipment.status!=="Handed Over")
        throw new AppError(409,"SHIPPING_RETURN_STATE_INVALID","Only active external shipments can be marked returned");
      const next={...shipment,status:"Returned to Sender",returnedAt:new Date().toISOString(),returnReason:reason};
      await client.query(
        "UPDATE orders SET legacy=jsonb_set(COALESCE(legacy,'{}'::jsonb),'{deliveryShipment}',$2::jsonb,true),version=version+1,updated_at=now() WHERE id=$1",
        [order.id,JSON.stringify(next)]);
      const v=await client.query<{version:string}>(
        "UPDATE domain_state_versions SET version=version+1,updated_at=now() WHERE domain='orders' RETURNING version::text");
      await client.query(
        `INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,request_id,old_values,new_values,metadata)
         VALUES('staff',$1,'EXTERNAL_SHIPMENT_RETURNED','orders',$2,$3,$4::jsonb,$5::jsonb,$6::jsonb)`,
        [actorId,order.id,requestId,JSON.stringify(shipment),JSON.stringify(next),JSON.stringify({reason})]);
      resultId=order.id;customerId=order.customer_user_id;version=Number(v.rows[0]?.version||1);
      await client.query("COMMIT");
    }catch(error){await client.query("ROLLBACK").catch(()=>undefined);throw error;}finally{client.release();}
    return this.ordersAfterCommit(version,undefined,[resultId],customerId?[customerId]:[]);
  }

  public async correctOrderShipment(actorId:string,orderRef:string,expectedVersion:number,
       companyId:string,trackingNumber:string,requestId:string,coverageConfirmed?:boolean):Promise<AdminOrdersState>{
    const client=await this.pool.connect();
    let orderId="",customerId:string|null=null,version=0;
    try{
      await client.query("BEGIN");
      const owner=await client.query<{is_owner:boolean}>(
        "SELECT is_owner FROM staff_users WHERE user_id=$1",[actorId]);
      if(!owner.rows[0]?.is_owner)
        throw new AppError(403,"OWNER_REQUIRED","Only the Owner can correct shipping after dispatch");
      const rows=await client.query<{id:string;customer_user_id:string|null;version:string;status:string;
         legacy:Record<string,unknown>|null;delivery_address:Record<string,unknown>|null}>(
        `SELECT id::text,customer_user_id::text,version::text,status,legacy,delivery_address
         FROM orders WHERE id::text=$1 OR order_code=$1 LIMIT 1 FOR UPDATE`,[orderRef]);
      const order=rows.rows[0];
      if(!order)throw new AppError(404,"ORDER_NOT_FOUND","Order not found");
      if(Number(order.version)!==expectedVersion)
        throw new AppError(409,"ORDER_STATE_STALE","Order changed; refresh first");
      const old=(order.legacy?.deliveryShipment||null) as DispatchedShipment|null;
      if(order.status!=="Out With Representative" || old?.type!=="external" || old.status!=="Handed Over")
        throw new AppError(409,"SHIPPING_CORRECTION_LOCKED","Only active externally dispatched orders can be corrected");
      const settings=await client.query<{data:Record<string,unknown>}>(
        "SELECT data FROM site_settings WHERE id='main'");
      const companies=Array.isArray(settings.rows[0]?.data?.shippingCompanies)
        ?settings.rows[0].data.shippingCompanies as ShippingCompany[]:[];
      let next:DispatchedShipment;
      try{next=dispatchShipment([DART_CARRIER,...companies],{
          companyId,trackingNumber,governorate:String(order.delivery_address?.governorate||""),
          coverageConfirmed,
          city:String(order.delivery_address?.city||""),area:String(order.delivery_address?.coverageArea||order.delivery_address?.area||""),
          now:old.dispatchedAt,
        });}
      catch(error){throw new AppError(422,"INVALID_SHIPPING_CORRECTION",error instanceof Error?error.message:"Invalid carrier");}
      if(next.type!=="external")throw new AppError(422,"EXTERNAL_COMPANY_REQUIRED","Use a separate workflow to return an order to Dart");
      const snapshot={...next,correctedAt:new Date().toISOString()};
      await client.query(
        `UPDATE orders SET legacy=jsonb_set(COALESCE(legacy,'{}'::jsonb),'{deliveryShipment}',$2::jsonb,true),
           version=version+1,updated_at=now() WHERE id=$1`,[order.id,JSON.stringify(snapshot)]);
      const v=await client.query<{version:string}>(
        "UPDATE domain_state_versions SET version=version+1,updated_at=now() WHERE domain='orders' RETURNING version::text");
      await client.query(
        `INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,request_id,old_values,new_values)
         VALUES('staff',$1,'SHIPPING_CORRECTED','orders',$2,$3,$4::jsonb,$5::jsonb)`,
        [actorId,order.id,requestId,JSON.stringify(old),JSON.stringify(snapshot)]);
      orderId=order.id;customerId=order.customer_user_id;version=Number(v.rows[0]?.version||1);
      await client.query("COMMIT");
    }catch(error){await client.query("ROLLBACK").catch(()=>undefined);throw error;}
    finally{client.release();}
    return this.ordersAfterCommit(version,undefined,[orderId],customerId?[customerId]:[]);
  }

  private async cartLinesForReservation(
    client: PoolClient,
    reservationId: string,
  ): Promise<CartReservationLine[]> {
    const lines = await client.query<{
      model_id: string;
      color: string;
      size: string;
      quantity: string;
      set_group_id: string | null;
      set_id: string | null;
      set_unit_index: number | null;
      set_cart_component_id: string | null;
      set_component_id: string | null;
      set_component_unit_index: number | null;
    }>(
      `SELECT i.model_id,i.color,i.size,count(*)::text AS quantity,
              sc.set_group_id,sc.set_id,sc.set_unit_index,sc.set_cart_component_id,
              sc.set_component_id,sc.set_component_unit_index
         FROM inventory_items i
         LEFT JOIN LATERAL (
           SELECT g.id::text AS set_group_id,g.set_id,g.unit_index AS set_unit_index,
                  c.id::text AS set_cart_component_id,c.component_id::text AS set_component_id,
                  c.component_unit_index AS set_component_unit_index
             FROM cart_set_components c
             JOIN cart_set_groups g ON g.id=c.group_id
            WHERE c.inventory_item_id=i.id
              AND g.reservation_id=$1
            LIMIT 1
         ) sc ON true
        WHERE i.cart_reservation_id=$1
          AND lower(i.status)='cart reserved'
          AND i.reservation_until > now()
          AND i.active
          AND NOT i.is_archived
          AND NOT i.is_deleted
        GROUP BY i.model_id,i.color,i.size,sc.set_group_id,sc.set_id,sc.set_unit_index,
                 sc.set_cart_component_id,sc.set_component_id,sc.set_component_unit_index
        ORDER BY sc.set_group_id NULLS FIRST,sc.set_unit_index NULLS FIRST,
                 sc.set_component_unit_index NULLS FIRST,i.model_id,i.color,i.size`,
      [reservationId],
    );
    return lines.rows.map((line) => ({
      modelId: line.model_id,
      color: line.color,
      size: line.size,
      quantity: Number(line.quantity || 0),
      ...(line.set_group_id
        ? {
            setGroupId: line.set_group_id,
            setId: String(line.set_id || ""),
            setUnitIndex: Number(line.set_unit_index || 0),
            setCartComponentId: String(line.set_cart_component_id || ""),
            setComponentId: String(line.set_component_id || ""),
            setComponentUnitIndex: Number(line.set_component_unit_index || 0),
          }
        : {}),
    }));
  }

  private async refreshCodRiskForOrder(
    client: PoolClient,
    orderId: string,
    customerUserId: string | null,
    finalMinor: number,
    options: {
      preserveVerification?: boolean;
      actorType?: "system" | "customer" | "staff";
      actorId?: string | null;
      reason?: string;
      requestId?: string | undefined;
    } = {},
  ): Promise<{
    riskLevel: CodRiskLevel;
    riskScore: number;
    riskReasons: string[];
    verificationRequired: boolean;
    verificationStatus: CodVerificationStatus;
    policyVersion: number;
    refusalsInWindow: number;
    changed: boolean;
  }> {
    const settingsResult = await client.query<{ data: Record<string, unknown> }>(
      "SELECT data FROM site_settings WHERE id='main'",
    );
    const settings = settingsResult.rows[0]?.data || {};
    const policy = resolveCodRiskPolicy(settings.codRisk);

    let priorOrderCount = 0;
    let refusalsInWindow = 0;
    let recentPriorOrders = 0;
    let verifiedPhone = false;

    if (customerUserId) {
      const statsResult = await client.query<{
        prior_orders: string;
        refusals_in_window: string;
        recent_prior_orders: string;
        verified_phone: boolean;
      }>(
        `SELECT
           (
             SELECT count(*)::text
               FROM orders prior
              WHERE prior.customer_user_id=$1
                AND prior.id<>$2
                AND NOT prior.is_deleted
           ) AS prior_orders,
           (
             SELECT count(*)::text
               FROM orders refused
              WHERE refused.customer_user_id=$1
                AND refused.status='Refused'
                AND NOT refused.is_deleted
                AND refused.updated_at >= now() - ($3::int * interval '1 day')
           ) AS refusals_in_window,
           (
             SELECT count(*)::text
               FROM orders recent
              WHERE recent.customer_user_id=$1
                AND recent.id<>$2
                AND NOT recent.is_deleted
                AND recent.created_at >= now() - ($4::int * interval '1 minute')
           ) AS recent_prior_orders,
           EXISTS (
             SELECT 1
               FROM account_phones phone
              WHERE phone.user_id=$1
                AND phone.account_type='customer'
                AND phone.verified_at IS NOT NULL
           ) AS verified_phone`,
        [
          customerUserId,
          orderId,
          policy.refusalWindowDays,
          policy.rapidRepeatWindowMinutes,
        ],
      );
      const stats = statsResult.rows[0];
      priorOrderCount = Number(stats?.prior_orders || 0);
      refusalsInWindow = Number(stats?.refusals_in_window || 0);
      recentPriorOrders = Number(stats?.recent_prior_orders || 0);
      verifiedPhone = Boolean(stats?.verified_phone);
    }

    const decision = evaluateCodRisk(
      {
        priorOrderCount,
        refusalsInWindow,
        recentOrderCount: recentPriorOrders + 1,
        verifiedPhone,
        orderValueMinor: Math.max(0, Math.round(finalMinor)),
      },
      policy,
    );
    const customerDecision = evaluateCodRisk(
      {
        priorOrderCount,
        refusalsInWindow,
        recentOrderCount: recentPriorOrders + 1,
        verifiedPhone,
        orderValueMinor: 0,
      },
      policy,
    );

    const currentResult = await client.query<{
      cod_risk_level: CodRiskLevel;
      cod_risk_score: number;
      cod_risk_reasons: string[];
      cod_refusals_in_window: number;
      cod_risk_policy_version: number;
      cod_verification_required: boolean;
      cod_verification_status: CodVerificationStatus;
    }>(
      `SELECT cod_risk_level, cod_risk_score, cod_risk_reasons,
              cod_refusals_in_window, cod_risk_policy_version,
              cod_verification_required, cod_verification_status
         FROM orders
        WHERE id=$1
        FOR UPDATE`,
      [orderId],
    );
    const current = currentResult.rows[0];
    if (!current) throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");

    let verificationStatus = decision.recommendedVerificationStatus;
    const preserveVerification = options.preserveVerification !== false;
    if (
      preserveVerification &&
      Number(current.cod_risk_policy_version) === policy.version &&
      current.cod_verification_status === "Verified" &&
      decision.recommendedVerificationStatus !== "Manual Review"
    ) {
      verificationStatus = "Verified";
    } else if (
      preserveVerification &&
      Number(current.cod_risk_policy_version) === policy.version &&
      current.cod_verification_status === "Failed" &&
      decision.verificationRequired
    ) {
      verificationStatus = "Failed";
    }

    const riskReasons = decision.riskReasons;
    const reason =
      riskReasons.length > 0 ? riskReasons.join(", ") : "No elevated COD risk signals";
    const currentReasons = Array.isArray(current.cod_risk_reasons)
      ? current.cod_risk_reasons
      : [];
    const changed =
      current.cod_risk_level !== decision.riskLevel ||
      Number(current.cod_risk_score) !== decision.riskScore ||
      JSON.stringify(currentReasons) !== JSON.stringify(riskReasons) ||
      Number(current.cod_refusals_in_window) !== refusalsInWindow ||
      Number(current.cod_risk_policy_version) !== policy.version ||
      Boolean(current.cod_verification_required) !== decision.verificationRequired ||
      current.cod_verification_status !== verificationStatus;

    if (changed) {
      await client.query(
        `UPDATE orders
            SET cod_risk_level=$2,
                cod_risk_score=$3,
                cod_risk_reasons=$4::jsonb,
                cod_refusals_in_window=$5,
                cod_risk_policy_version=$6,
                cod_verification_required=$7,
                cod_verification_status=$8,
                cod_verification_reason=$9,
                cod_verified_at=CASE WHEN $8='Verified' THEN cod_verified_at ELSE NULL END,
                cod_verified_by=CASE WHEN $8='Verified' THEN cod_verified_by ELSE NULL END,
                version=version+1,
                updated_at=now()
          WHERE id=$1`,
        [
          orderId,
          decision.riskLevel,
          decision.riskScore,
          JSON.stringify(riskReasons),
          refusalsInWindow,
          policy.version,
          decision.verificationRequired,
          verificationStatus,
          reason,
        ],
      );
      await client.query(
        `INSERT INTO cod_verification_events (
           order_id, customer_user_id, event_type, risk_level, risk_score,
           verification_status, policy_version, reason, actor_type, actor_id, metadata
         ) VALUES ($1,$2,'RISK_EVALUATED',$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
        [
          orderId,
          customerUserId,
          decision.riskLevel,
          decision.riskScore,
          verificationStatus,
          policy.version,
          options.reason || reason,
          options.actorType || "system",
          options.actorId || null,
          JSON.stringify({
            riskReasons,
            refusalsInWindow,
            priorOrderCount,
            recentOrderCount: recentPriorOrders + 1,
            verifiedPhone,
            orderValueMinor: Math.max(0, Math.round(finalMinor)),
          }),
        ],
      );
      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id, metadata
         ) VALUES ($1,$2,'COD_RISK_EVALUATED','orders',$3,$4,$5::jsonb)`,
        [
          options.actorType || "system",
          options.actorId || null,
          orderId,
          options.requestId || null,
          JSON.stringify({
            riskLevel: decision.riskLevel,
            riskScore: decision.riskScore,
            verificationStatus,
            policyVersion: policy.version,
            refusalsInWindow,
            reason: options.reason || "",
          }),
        ],
      );
    }

    if (customerUserId) {
      await client.query(
        `UPDATE customers
            SET cod_risk_level=$2,
                cod_risk_score=$3,
                cod_risk_reasons=$4::jsonb,
                cod_refusals_in_window=$5,
                cod_risk_policy_version=$6,
                cod_risk_updated_at=now(),
                updated_at=now()
          WHERE user_id=$1`,
        [
          customerUserId,
          customerDecision.riskLevel,
          customerDecision.riskScore,
          JSON.stringify(customerDecision.riskReasons),
          refusalsInWindow,
          policy.version,
        ],
      );
    }

    return {
      riskLevel: decision.riskLevel,
      riskScore: decision.riskScore,
      riskReasons,
      verificationRequired: decision.verificationRequired,
      verificationStatus,
      policyVersion: policy.version,
      refusalsInWindow,
      changed,
    };
  }

  private async refreshActiveCustomerCodRisk(
    client: PoolClient,
    customerUserId: string,
    excludedOrderId: string,
    actorId: string | null,
    requestId?: string,
  ): Promise<void> {
    const rows = await client.query<{ id: string; final_minor: string }>(
      `SELECT id::text, final_minor::text
         FROM orders
        WHERE customer_user_id=$1
          AND id<>$2
          AND status IN ('New','Accepted')
          AND NOT is_deleted
          AND lower(payment_method) LIKE '%cash%'
        ORDER BY created_at
        FOR UPDATE`,
      [customerUserId, excludedOrderId],
    );
    for (const row of rows.rows) {
      await this.refreshCodRiskForOrder(
        client,
        row.id,
        customerUserId,
        Number(row.final_minor || 0),
        {
          preserveVerification: false,
          actorType: actorId ? "staff" : "system",
          actorId,
          requestId,
          reason: "CUSTOMER_REFUSAL_PROFILE_CHANGED",
        },
      );
    }
  }

  public async publicLeaderboard(): Promise<{
    period: string;
    rows: Array<{
      rank: number;
      name: string;
      orders: number;
      items: number;
    }>;
  }> {
    const policy = await this.pool.query<{data: Record<string, unknown>}>(
      "SELECT data FROM site_settings WHERE id='main'"
    );
    if (!isDartCardEnabled(policy.rows[0]?.data)) return { period: "", rows: [] };
    return readPublicLeaderboard(this.pool);
  }

  public async validatePromotionCode(
    customerUserId: string,
    code: string,
  ): Promise<{
    valid: boolean;
    promotion: Record<string, unknown> | null;
    message?: string;
  }> {
    const client = await this.pool.connect();
    try {
      const rows = await readRelationalDashboardDomain(
        client,
        "promotions",
      ) as Record<string, unknown>[];
      const normalizedCode = String(code || "").trim().toUpperCase();
      const row = rows.find((item) =>
        String(item.code || "").trim().toUpperCase() === normalizedCode &&
        String(item.status || "Active").toLowerCase() === "active" &&
        !item.isArchived &&
        !item.isDeleted,
      );
      if (!row || !promotionDateActive(row)) {
        return { valid: false, promotion: null, message: "Promotion code is invalid or expired" };
      }
      const percent = promotionPercentage(row);
      if (!percent) {
        return { valid: false, promotion: null, message: "Promotion has no active discount" };
      }
      const stats = await customerPurchaseStats(client, customerUserId);
      if (!promotionTargetsCustomer(row, stats)) {
        return { valid: false, promotion: null, message: "This promotion is not available for this account" };
      }
      return {
        valid: true,
        promotion: {
          id: String(row.id || ""),
          code: normalizedCode,
          type: "Promotion",
          percent,
          startsAt: row.startsAt || row.startDate || "",
          endsAt: row.endsAt || row.endDate || "",
        },
      };
    } finally {
      client.release();
    }
  }

  public async reserveCart(
    reservationId: string,
    lines: CartLineInput[],
    customerUserId?: string,
    guestOwnerHash?: string,
  ): Promise<{ reservationId: string; expiresAt: Date; reservedItems: number }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize every cart mutation for this owner before locking reservation rows.
      if (customerUserId) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dart:customer-rewards:${customerUserId}`]);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dart:cart:${reservationId}`]);
      await this.releaseExpired(client);
      await client.query(
        "SELECT set_config('dart.skip_waitlist_allocation','1',true)",
      );

      const completed = await client.query<{ response_body: Record<string, unknown> }>(
        "SELECT response_body FROM idempotency_keys WHERE scope=$1 AND key_hash=$2 AND status='completed'",
        [customerUserId ? `order.create:${customerUserId}` : `order.guest:${guestOwnerHash}`,
          createHash("sha256").update(`checkout-${reservationId}`).digest("hex")]);
      if (completed.rows[0]?.response_body) {
        throw new AppError(409, "CART_ALREADY_CHECKED_OUT", "Your previous order was confirmed. Add the next items to a new cart.",
          { completedOrder: customerOrderView(completed.rows[0].response_body) });
      }

      const currentReservation = await client.query<{
        customer_user_id: string | null;
        guest_owner_hash: string | null;
      }>(
        `SELECT customer_user_id::text, guest_owner_hash
           FROM cart_reservations
          WHERE id=$1
            AND source='cart'
          FOR UPDATE`,
        [reservationId],
      );
      const current = currentReservation.rows[0];
      if (current) {
        if (customerUserId) {
          if (
            current.customer_user_id &&
            current.customer_user_id !== customerUserId
          ) {
            throw new AppError(
              403,
              "RESERVATION_OWNERSHIP_INVALID",
              "This cart reservation belongs to another account",
            );
          }
          if (
            !current.customer_user_id &&
            (!current.guest_owner_hash || current.guest_owner_hash !== guestOwnerHash)
          ) {
            throw new AppError(
              403,
              "RESERVATION_OWNERSHIP_INVALID",
              "This guest cart belongs to another browser",
            );
          }
        } else {
          if (!guestOwnerHash) {
            throw new AppError(
              403,
              "GUEST_CART_OWNER_REQUIRED",
              "Guest cart ownership could not be verified",
            );
          }
          if (
            current.customer_user_id ||
            !current.guest_owner_hash ||
            current.guest_owner_hash !== guestOwnerHash
          ) {
            throw new AppError(
              403,
              "RESERVATION_OWNERSHIP_INVALID",
              "This cart reservation belongs to another session",
            );
          }
        }
      }

      if (customerUserId) {
        const otherReservations = await client.query<{ id: string }>(
          `SELECT id
             FROM cart_reservations
            WHERE customer_user_id=$1
              AND source='cart'
              AND id<>$2
            FOR UPDATE`,
          [customerUserId, reservationId],
        );
        const otherIds = otherReservations.rows.map((row) => row.id);
        if (otherIds.length) {
          throw new AppError(409, "CART_CONFLICT", "Your account already has a cart. Reload it before editing.",
            { reservationId: otherIds[0] });
        }
      } else if (guestOwnerHash) {
        const otherReservations = await client.query<{ id: string }>(
          `SELECT id
             FROM cart_reservations
            WHERE customer_user_id IS NULL
              AND source='cart'
              AND guest_owner_hash=$1
              AND id<>$2
            FOR UPDATE`,
          [guestOwnerHash, reservationId],
        );
        const otherIds = otherReservations.rows.map((row) => row.id);
        if (otherIds.length) {
          await client.query(
            `UPDATE inventory_items
                SET status='In stock',
                    cart_reservation_id=NULL,
                    reservation_until=NULL,
                    version=version+1,
                    updated_at=now()
              WHERE cart_reservation_id = ANY($1::text[])
                AND lower(status)='cart reserved'`,
            [otherIds],
          );
          await client.query(
            "DELETE FROM cart_reservations WHERE id = ANY($1::text[])",
            [otherIds],
          );
        }
      }

      await client.query(
        `UPDATE inventory_items
            SET status='In stock', cart_reservation_id=NULL, reservation_until=NULL,
                version=version+1, updated_at=now()
          WHERE cart_reservation_id=$1 AND lower(status)='cart reserved'`,
        [reservationId],
      );
      await client.query("DELETE FROM cart_reservations WHERE id=$1", [reservationId]);

      const expiresResult = await client.query<{ expires_at: Date }>(
        "SELECT now() + interval '15 minutes' AS expires_at",
      );
      const expiresAt = expiresResult.rows[0]!.expires_at;
      const pricingSnapshot: Array<Record<string, unknown>> = [];

      await client.query(
        `INSERT INTO cart_reservations (
           id, customer_user_id, guest_owner_hash, expires_at, source
         ) VALUES ($1,$2,$3,$4,'cart')`,
        [
          reservationId,
          customerUserId ?? null,
          customerUserId ? null : guestOwnerHash ?? null,
          expiresAt,
        ],
      );

      let reservedItems = 0;
      for (const input of lines) {
        const modelId = normalized(input.modelId);
        const color = normalized(input.color);
        const size = normalized(input.size);
        const quantity = Number(input.quantity);

        const modelResult = await client.query<{
          size_options: Array<{ name?: string; active?: boolean }> | null;
          color_options: Array<{ name?: string; active?: boolean }> | null;
          selling_minor: string;
          discount_percent: string;
        }>(
          `SELECT size_options, color_options,
                  selling_minor::text, discount_percent::text
             FROM catalog_models
            WHERE model_id=$1 AND active AND NOT is_archived AND NOT is_deleted
            FOR SHARE`,
          [modelId],
        );
        const model = modelResult.rows[0];
        if (!model) {
          throw new AppError(409, "MODEL_UNAVAILABLE", "A product in your cart is no longer available");
        }
        const sizeOk = (model.size_options || []).some(
          (option) => String(option?.name) === size && option?.active !== false,
        );
        const colorOk = (model.color_options || []).some(
          (option) => String(option?.name) === color && option?.active !== false,
        );
        if (!sizeOk || !colorOk) {
          throw new AppError(409, "VARIANT_UNAVAILABLE", "A selected size or color is no longer available");
        }

        const sellingMinor = Number(model.selling_minor || 0);
        const modelDiscountPercent = Number(model.discount_percent || 0);
        const effectiveCatalogDiscountPercent = modelDiscountPercent;
        pricingSnapshot.push({
          modelId,
          color,
          size,
          quantity,
          sellingMinor,
          discountPercent: effectiveCatalogDiscountPercent,
          finalUnitMinor: finalModelPriceMinor(
            sellingMinor,
            effectiveCatalogDiscountPercent,
          ),
        });

        const available = await client.query<{ id: string }>(
          `SELECT id
             FROM inventory_items
            WHERE model_id=$1
              AND color=$2
              AND size=$3
              AND active
              AND NOT is_archived
              AND NOT is_deleted
              AND lower(status)='in stock'
            ORDER BY created_at, id
            FOR UPDATE SKIP LOCKED
            LIMIT $4`,
          [modelId, color, size, quantity],
        );
        if (available.rows.length !== quantity) {
          throw new AppError(
            409,
            "STOCK_INSUFFICIENT",
            `Only ${available.rows.length} item(s) are currently available for ${modelId} / ${color} / ${size}`,
          );
        }
        const ids = available.rows.map((row) => row.id);
        await client.query(
          `UPDATE inventory_items
              SET status='Cart Reserved',
                  cart_reservation_id=$1,
                  reservation_until=$2,
                  version=version+1,
                  updated_at=now()
            WHERE id = ANY($3::text[])`,
          [reservationId, expiresAt, ids],
        );
        reservedItems += ids.length;
      }

      await client.query(
        `UPDATE cart_reservations
            SET pricing_snapshot=$2::jsonb,
                updated_at=now()
          WHERE id=$1`,
        [reservationId, JSON.stringify(pricingSnapshot)],
      );

      await client.query(
        "SELECT set_config('dart.skip_waitlist_allocation','0',true)",
      );
      await client.query(
        `UPDATE waitlist_allocations wa
            SET expires_at=$2,
                version=version+1,
                updated_at=now()
          WHERE wa.status='cart'
            AND wa.cart_reservation_id=$1
            AND EXISTS (
              SELECT 1
                FROM inventory_items i
               WHERE i.id=wa.inventory_item_id
                 AND i.cart_reservation_id=$1
                 AND lower(i.status)='cart reserved'
            )`,
        [reservationId, expiresAt],
      );

      const reboundWaiting = await client.query<{ waitlist_entry_id: string }>(
        `WITH needs AS (
           SELECT wa.id AS allocation_id,
                  w.id AS waitlist_entry_id,
                  w.model_id,
                  w.size,
                  wa.offered_color,
                  row_number() OVER (
                    PARTITION BY w.model_id,w.size,wa.offered_color
                    ORDER BY w.confirmed_at,w.requested_at,w.id
                  ) AS rn
             FROM waitlist_allocations wa
             JOIN waitlist_entries w ON w.id=wa.waitlist_entry_id
            WHERE wa.status='cart'
              AND wa.cart_reservation_id=$1
              AND w.status='confirmed'
              AND NOT EXISTS (
                SELECT 1
                  FROM inventory_items old_item
                 WHERE old_item.id=wa.inventory_item_id
                   AND old_item.cart_reservation_id=$1
                   AND lower(old_item.status)='cart reserved'
              )
         ),
         available AS (
           SELECT i.id AS inventory_item_id,
                  i.model_id,
                  i.size,
                  i.color,
                  row_number() OVER (
                    PARTITION BY i.model_id,i.size,i.color
                    ORDER BY i.created_at,i.id
                  ) AS rn
             FROM inventory_items i
            WHERE i.cart_reservation_id=$1
              AND lower(i.status)='cart reserved'
              AND NOT EXISTS (
                SELECT 1
                  FROM waitlist_allocations current_allocation
                 WHERE current_allocation.inventory_item_id=i.id
                   AND current_allocation.cart_reservation_id=$1
                   AND current_allocation.status='cart'
              )
         ),
         matches AS (
           SELECT needs.allocation_id,
                  needs.waitlist_entry_id,
                  available.inventory_item_id
             FROM needs
             JOIN available
               ON available.model_id=needs.model_id
              AND available.size=needs.size
              AND available.color=needs.offered_color
              AND available.rn=needs.rn
         )
         UPDATE waitlist_allocations wa
            SET inventory_item_id=matches.inventory_item_id,
                expires_at=$2,
                version=wa.version+1,
                updated_at=now()
           FROM matches
          WHERE wa.id=matches.allocation_id
          RETURNING wa.waitlist_entry_id::text`,
        [reservationId, expiresAt],
      );

      await client.query(
        `UPDATE waitlist_entries w
            SET reserved_until=$2,
                version=w.version+1,
                updated_at=now()
          WHERE w.status='confirmed'
            AND EXISTS (
              SELECT 1
                FROM waitlist_allocations wa
                JOIN inventory_items i ON i.id=wa.inventory_item_id
               WHERE wa.waitlist_entry_id=w.id
                 AND wa.cart_reservation_id=$1
                 AND wa.status='cart'
                 AND i.cart_reservation_id=$1
                 AND lower(i.status)='cart reserved'
            )`,
        [reservationId, expiresAt],
      );

      const expiredWaiting = await client.query<{ waitlist_entry_id: string }>(
        `WITH expired_allocations AS (
           UPDATE waitlist_allocations wa
              SET status='expired',
                  released_at=now(),
                  release_reason=COALESCE(
                    release_reason,
                    'confirmed_item_removed_from_cart'
                  ),
                  version=wa.version+1,
                  updated_at=now()
            WHERE wa.status='cart'
              AND wa.cart_reservation_id=$1
              AND NOT EXISTS (
                SELECT 1
                  FROM inventory_items i
                 WHERE i.id=wa.inventory_item_id
                   AND i.cart_reservation_id=$1
                   AND lower(i.status)='cart reserved'
              )
            RETURNING wa.waitlist_entry_id
         )
         UPDATE waitlist_entries w
            SET status='expired',
                reserved_until=NULL,
                version=w.version+1,
                updated_at=now()
           FROM expired_allocations expired
          WHERE w.id=expired.waitlist_entry_id
            AND w.status='confirmed'
          RETURNING w.id::text AS waitlist_entry_id`,
        [reservationId],
      );

      const waitingChangedIds = [
        ...new Set([
          ...reboundWaiting.rows.map((row) => row.waitlist_entry_id),
          ...expiredWaiting.rows.map((row) => row.waitlist_entry_id),
        ]),
      ];
      if (waitingChangedIds.length) {
        await client.query(
          `INSERT INTO audit_logs(
             actor_type,actor_id,action,entity_type,entity_id,metadata
           )
           SELECT 'system',NULL,
                  CASE
                    WHEN id = ANY($1::uuid[])
                      THEN 'WAITLIST_CART_PHYSICAL_ITEM_REBOUND'
                    ELSE 'WAITLIST_CONFIRMED_CART_RELEASED'
                  END,
                  'waitlist',
                  id::text,
                  jsonb_build_object(
                    'reservationId',$3,
                    'source','cart_rebuild'
                  )
             FROM unnest($2::uuid[]) AS ids(id)`,
          [
            reboundWaiting.rows.map((row) => row.waitlist_entry_id),
            waitingChangedIds,
            reservationId,
          ],
        );
        await client.query(
          "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='waiting'",
        );
      }

      await client.query(
        `SELECT dart_waitlist_try_allocate_item(candidate.id)
           FROM (
             SELECT id
               FROM inventory_items
              WHERE active
                AND NOT is_archived
                AND NOT is_deleted
                AND lower(status)='in stock'
                AND EXISTS (
                  SELECT 1 FROM waitlist_entries
                   WHERE status='waiting' AND eligible_after<=now()
                )
              ORDER BY updated_at DESC,id
              LIMIT 100
              FOR UPDATE SKIP LOCKED
           ) candidate`,
      );
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
      );
      await client.query("COMMIT");
      return { reservationId, expiresAt, reservedItems };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  public async customerCart(
    customerUserId: string,
  ): Promise<{
    cart: null | {
      reservationId: string;
      expiresAt: string;
      lines: CartReservationLine[];
    };
  }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.releaseExpired(client);
      const reservation = await client.query<{
        id: string;
        expires_at: Date;
      }>(
        `SELECT id, expires_at
           FROM cart_reservations
          WHERE customer_user_id=$1
            AND source='cart'
            AND expires_at > now()
          ORDER BY updated_at DESC
          LIMIT 1
          FOR SHARE`,
        [customerUserId],
      );
      const row = reservation.rows[0];
      if (!row) {
        await client.query("COMMIT");
        return { cart: null };
      }
      const lines = await this.cartLinesForReservation(client, row.id);
      await client.query("COMMIT");
      if (!lines.length) {
        return { cart: null };
      }
      return {
        cart: {
          reservationId: row.id,
          expiresAt: row.expires_at.toISOString(),
          lines,
        },
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  public async guestCartForOwner(guestOwnerHash: string) {
    const result = await this.pool.query<{ id: string }>(
      `SELECT id FROM cart_reservations
        WHERE customer_user_id IS NULL AND guest_owner_hash=$1 AND source='cart'
          AND expires_at > now() ORDER BY updated_at DESC LIMIT 1`, [guestOwnerHash]);
    return result.rows[0] ? this.guestCart(result.rows[0].id, guestOwnerHash) : { cart: null };
  }

  public async guestCart(
    reservationId: string,
    guestOwnerHash: string,
  ): Promise<{
    cart: null | {
      reservationId: string;
      expiresAt: string;
      lines: CartReservationLine[];
    };
  }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.releaseExpired(client);
      const reservation = await client.query<{
        id: string;
        expires_at: Date;
        customer_user_id: string | null;
        guest_owner_hash: string | null;
      }>(
        `SELECT id, expires_at, customer_user_id::text, guest_owner_hash
           FROM cart_reservations
          WHERE id=$1
            AND source='cart'
            AND expires_at > now()
          FOR SHARE`,
        [reservationId],
      );
      const row = reservation.rows[0];
      if (!row) {
        await client.query("COMMIT");
        return { cart: null };
      }
      if (row.customer_user_id || !row.guest_owner_hash || row.guest_owner_hash !== guestOwnerHash) {
        throw new AppError(403, "RESERVATION_OWNERSHIP_INVALID", "This guest cart belongs to another browser");
      }
      const lines = await this.cartLinesForReservation(client, row.id);
      await client.query("COMMIT");
      if (!lines.length) return { cart: null };
      return {
        cart: {
          reservationId: row.id,
          expiresAt: row.expires_at.toISOString(),
          lines,
        },
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  public async claimGuestCart(
    reservationId: string,
    customerUserId: string,
    guestOwnerHash?: string,
    replaceReservationId?: string,
    replaceCartVersion?: string,
  ): Promise<{ reservationId: string; expiresAt: Date; reservedItems: number }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dart:customer-rewards:${customerUserId}`]);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dart:cart:${reservationId}`]);
      await this.releaseExpired(client);

      const reservationResult = await client.query<{
        id: string;
        customer_user_id: string | null;
        guest_owner_hash: string | null;
        expires_at: Date;
      }>(
        `SELECT id, customer_user_id::text, guest_owner_hash, expires_at
           FROM cart_reservations
          WHERE id=$1
            AND source='cart'
            AND expires_at > now()
          FOR UPDATE`,
        [reservationId],
      );
      const reservation = reservationResult.rows[0];
      if (!reservation) {
        throw new AppError(
          409,
          "CART_RESERVATION_EXPIRED",
          "This cart reservation has expired",
        );
      }
      if (
        reservation.customer_user_id &&
        reservation.customer_user_id !== customerUserId
      ) {
        throw new AppError(
          403,
          "RESERVATION_OWNERSHIP_INVALID",
          "This cart reservation belongs to another account",
        );
      }
      if (
        !reservation.customer_user_id &&
        (!guestOwnerHash ||
          !reservation.guest_owner_hash ||
          reservation.guest_owner_hash !== guestOwnerHash)
      ) {
        throw new AppError(
          403,
          "RESERVATION_OWNERSHIP_INVALID",
          "This guest cart belongs to another browser",
        );
      }

      const otherReservations = await client.query<{ id: string; cart_version: string }>(
        `SELECT id, updated_at::text AS cart_version
           FROM cart_reservations
          WHERE customer_user_id=$1
            AND source='cart'
            AND id<>$2 AND expires_at > now()
          FOR UPDATE`,
        [customerUserId, reservationId],
      );
      const otherIds = otherReservations.rows.map((row) => row.id);
      if (otherIds.length && (otherIds.length !== 1 || otherIds[0] !== replaceReservationId || otherReservations.rows[0]?.cart_version !== replaceCartVersion)) {
        throw new AppError(409, "CART_CONFLICT", "Your account already has a cart. Choose which cart to keep.",
          { reservationId: otherIds[0], cartVersion: otherReservations.rows[0]?.cart_version });
      }
      if (otherIds.length) {
        await client.query(
          `UPDATE inventory_items
              SET status='In stock',
                  cart_reservation_id=NULL,
                  reservation_until=NULL,
                  version=version+1,
                  updated_at=now()
            WHERE cart_reservation_id = ANY($1::text[])
              AND lower(status)='cart reserved'`,
          [otherIds],
        );
        await client.query(
          "DELETE FROM cart_reservations WHERE id = ANY($1::text[])",
          [otherIds],
        );
      }

      if (!reservation.customer_user_id) {
        await client.query(
          `UPDATE cart_reservations
              SET customer_user_id=$2,
                  guest_owner_hash=NULL,
                  updated_at=now()
            WHERE id=$1`,
          [reservationId, customerUserId],
        );
      }

      const countResult = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM inventory_items
          WHERE cart_reservation_id=$1
            AND lower(status)='cart reserved'
            AND reservation_until > now()
            AND active
            AND NOT is_archived
            AND NOT is_deleted`,
        [reservationId],
      );
      const reservedItems = Number(countResult.rows[0]?.count || 0);
      if (!reservedItems) {
        throw new AppError(
          409,
          "CART_RESERVATION_EXPIRED",
          "This cart reservation no longer contains reserved items",
        );
      }

      if (otherIds.length) {
        await client.query(
          "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
        );
      }
      await client.query(
        `INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,metadata)
          VALUES('customer',$1,'CART_CLAIMED','cart_reservations',$2,$3::jsonb)`,
        [customerUserId, reservationId, JSON.stringify({ replacedReservationId: otherIds[0] || null })]);
      await client.query("COMMIT");
      return {
        reservationId,
        expiresAt: reservation.expires_at,
        reservedItems,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  public adminReleaseCartItem(actorId: string, itemId: string, expectedVersion: number, reservationId: string, requestId: string) {
    return releaseAdminCartItem(this.pool, actorId, itemId, expectedVersion, reservationId, requestId);
  }

  public async releaseCustomerCart(customerUserId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dart:customer-rewards:${customerUserId}`]);
      const reservations = await client.query<{ id: string }>(
        `SELECT id
           FROM cart_reservations
          WHERE customer_user_id=$1
            AND source='cart'
          FOR UPDATE`,
        [customerUserId],
      );
      const ids = reservations.rows.map((row) => row.id);
      let changed = false;
      if (ids.length) {
        const released = await client.query(
          `UPDATE inventory_items
              SET status='In stock',
                  cart_reservation_id=NULL,
                  reservation_until=NULL,
                  version=version+1,
                  updated_at=now()
            WHERE cart_reservation_id = ANY($1::text[])
              AND lower(status)='cart reserved'`,
          [ids],
        );
        changed = (released.rowCount ?? 0) > 0;
        await client.query(
          "DELETE FROM cart_reservations WHERE id = ANY($1::text[])",
          [ids],
        );
      }
      if (changed) {
        await client.query(
          "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  public async releaseCart(
    reservationId: string,
    guestOwnerHash: string,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const reservationResult = await client.query<{
        customer_user_id: string | null;
        guest_owner_hash: string | null;
      }>(
        `SELECT customer_user_id::text, guest_owner_hash
           FROM cart_reservations
          WHERE id=$1
            AND source='cart'
          FOR UPDATE`,
        [reservationId],
      );
      const reservation = reservationResult.rows[0];
      if (!reservation) {
        await client.query("COMMIT");
        return;
      }
      if (
        reservation.customer_user_id ||
        !reservation.guest_owner_hash ||
        reservation.guest_owner_hash !== guestOwnerHash
      ) {
        throw new AppError(
          403,
          "RESERVATION_OWNERSHIP_INVALID",
          "This guest cart belongs to another session",
        );
      }

      const result = await client.query(
        `UPDATE inventory_items
            SET status='In stock', cart_reservation_id=NULL, reservation_until=NULL,
                version=version+1, updated_at=now()
          WHERE cart_reservation_id=$1 AND lower(status)='cart reserved'`,
        [reservationId],
      );
      await client.query("DELETE FROM cart_reservations WHERE id=$1", [reservationId]);
      if ((result.rowCount ?? 0) > 0) {
        await client.query(
          "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async checkoutReservation(client: PoolClient, customerUserId: string | null, reservationId: string, guestOwnerHash?: string, claim = false) {
      const reservationResult = await client.query<{
        customer_user_id: string | null;
        guest_owner_hash: string | null;
        expires_at: Date;
        pricing_snapshot: Array<Record<string, unknown>>;
      }>(
        `SELECT customer_user_id::text, guest_owner_hash, expires_at,
                pricing_snapshot
           FROM cart_reservations
          WHERE id=$1
            AND source='cart'
          FOR UPDATE`,
        [reservationId],
      );
      const reservation = reservationResult.rows[0];
      if (!reservation || reservation.expires_at.getTime() <= Date.now()) {
        throw new AppError(409, "RESERVATION_EXPIRED", "Your cart reservation has expired");
      }
      if (reservation.customer_user_id && reservation.customer_user_id !== customerUserId) {
        throw new AppError(403, "RESERVATION_OWNERSHIP_INVALID", "This cart reservation belongs to another account");
      }
      if (
        !reservation.customer_user_id &&
        (!reservation.guest_owner_hash || reservation.guest_owner_hash !== guestOwnerHash)
      ) {
        throw new AppError(
          403,
          "RESERVATION_OWNERSHIP_INVALID",
          "This guest cart belongs to another browser",
        );
      }
      if (claim) await client.query(
        `UPDATE cart_reservations
            SET customer_user_id=$2,
                guest_owner_hash=NULL,
                updated_at=now()
          WHERE id=$1`,
        [reservationId, customerUserId],
      );

      return reservation;
  }

  private async checkoutInventory(client: PoolClient, reservationId: string) {
      const itemResult = await client.query<LockedItem>(
        `SELECT i.id, i.item_code, i.model_id, i.color, i.size,
                m.name AS model_name, m.category, i.cost_snapshot_minor::text,
                m.selling_minor::text, m.discount_percent::text
           FROM inventory_items i
           JOIN catalog_models m ON m.model_id=i.model_id
          WHERE i.cart_reservation_id=$1
            AND lower(i.status)='cart reserved'
            AND i.reservation_until > now()
            AND i.active AND NOT i.is_archived AND NOT i.is_deleted
            AND m.active AND NOT m.is_archived AND NOT m.is_deleted
          ORDER BY i.created_at, i.id
          FOR UPDATE OF i`,
        [reservationId],
      );
      if (!itemResult.rows.length) {
        throw new AppError(409, "RESERVATION_EMPTY", "No reserved items remain in this cart");
      }

      return itemResult;
  }

  private async checkoutPricing(
    client: PoolClient, customerUserId: string | null, reservationId: string,
    items: LockedItem[], settings: Record<string, unknown>, requestedCode?: string, guest = false,
  ) {
      const setResult = await client.query<{
        inventory_item_id: string; allocated_base_minor: string; allocated_final_minor: string;
        discount_source: string; discount_percent: string; discount_reference: string | null;
      }>(`SELECT c.inventory_item_id::text,c.allocated_base_minor::text,c.allocated_final_minor::text,
                 g.discount_source,g.discount_percent::text,g.discount_reference
            FROM cart_set_components c JOIN cart_set_groups g ON g.id=c.group_id
           WHERE g.reservation_id=$1`, [reservationId]);
      const setPrices = new Map(setResult.rows.map((row) => [row.inventory_item_id, row]));
      const hasSetBirthday = setResult.rows.some((row) => row.discount_source === "Birthday");
      const setCardCodes = new Set(setResult.rows.filter((row) => row.discount_source === "Dart Card").map((row) => String(row.discount_reference || "")));
      const extraReservations = await client.query<{ card_code: string; pieces: string }>(`
        SELECT card_code,sum(pieces)::text AS pieces FROM (
          SELECT card_code,piece_count AS pieces FROM set_loyalty_cart_reservations
           WHERE customer_user_id=$1 AND expires_at>now()
          UNION ALL
          SELECT slu.card_code,slu.piece_count-slu.returned_piece_count FROM set_loyalty_usage slu
          JOIN orders o ON o.id=slu.order_id
           WHERE o.customer_user_id=$1 AND slu.status='Reserved' AND NOT EXISTS (
             SELECT 1 FROM jsonb_array_elements(dart_order_benefits(o.promotion)) benefit
              WHERE benefit->>'type'='Dart Card' AND benefit->>'cardId'=slu.card_code
           )
        ) claims GROUP BY card_code`, [customerUserId]);
      const extraCardReservations = new Map(extraReservations.rows.map((row) => [row.card_code, Number(row.pieces)]));
      const customerPromotionResult = await client.query<{
        client_code: string;
        birthday: string | null;
      }>(
        "SELECT client_code, birthday::text FROM customers WHERE user_id=$1 FOR SHARE",
        [customerUserId],
      );
      const customerPromotion = customerPromotionResult.rows[0];
      if (!customerPromotion && !guest) {
        throw new AppError(404, "CUSTOMER_NOT_FOUND", "Customer account not found");
      }

      const promotionStatesResult = await client.query<{
        domain: string;
        version: string;
      }>(
        `SELECT domain, version::text
           FROM dashboard_domain_state
          WHERE domain IN ('birthday_rewards','cards','promotions')
          FOR UPDATE`,
      );
      const promotionStates = new Map<string, { version: number; data: unknown[] }>();
      for (const row of promotionStatesResult.rows) {
        promotionStates.set(row.domain, {
          version: Number(row.version || 1),
          data: await readRelationalDashboardDomain(
            client,
            row.domain as "birthday_rewards" | "cards" | "promotions",
          ),
        });
      }
      const birthdayState = promotionStates.get("birthday_rewards");
      const cardState = promotionStates.get("cards");
      const promotionsState = promotionStates.get("promotions");
      if (!birthdayState || !cardState || !promotionsState) {
        throw new AppError(500, "PROMOTION_STATE_MISSING", "Promotion state is not initialized");
      }

      const resolvedCampaign = await new PromotionService(this.pool).resolveForCheckoutInTransaction(
        client, customerUserId, reservationId, requestedCode,
        items.map((row) => ({ itemCode: row.item_code, modelId: row.model_id, category: row.category || "",
          sellingMinor: Number(row.selling_minor), modelDiscountPercent: Number(row.discount_percent || 0), isSet: setPrices.has(row.id) })), guest,
      );

      let promotion: Record<string, unknown> | null = null;
      let promotionPercent = 0;
      let campaign: Record<string, unknown> | null = null;
      let birthdayBenefit: Record<string, unknown> | null = null;
      let cardBenefit: Record<string, unknown> | null = null;
      let birthdayReward: Record<string, unknown> | null = null;
      let appliedCard: Record<string, unknown> | null = null;
      let cardRemainingItems = 0;
      const hasUndiscountedItems = items.some(
        (row) => !setPrices.has(row.id) && Number(row.discount_percent || 0) <= 0,
      );

      // Priority for every undiscounted item: Campaign, Manual, Birthday, then Dart Card.
      // Model/item discount is evaluated first per line below and never stacks.
      if (hasUndiscountedItems && resolvedCampaign.code) {
        const normalizedCode = String(resolvedCampaign.code).trim().toUpperCase();
        const codePromotion = (promotionsState.data as Record<string, unknown>[]).find(
          (row) =>
            String(row.code || "").trim().toUpperCase() === normalizedCode &&
            String(row.status || "Active").toLowerCase() === "active" &&
            !row.isArchived &&
            !row.isDeleted,
        );
        if (
          !codePromotion ||
          !promotionDateActive(codePromotion) ||
          (!promotionPercentage(codePromotion) && !["fixed", "gift", "freeShipping"].includes(String(codePromotion.discountKind)))
        ) {
          throw new AppError(
            409,
            "PROMOTION_INVALID",
            "Promotion code is invalid, expired or no longer active",
          );
        }
        const stats = await customerPurchaseStats(client, customerUserId!);
        if (!promotionTargetsCustomer(codePromotion, stats)) {
          throw new AppError(
            409,
            "PROMOTION_NOT_ELIGIBLE",
            "This promotion is not available for this account",
          );
        }
        promotionPercent = promotionPercentage(codePromotion);
        campaign = codePromotion;
        promotion = {
          id: String(codePromotion.id || ""),
          type: "Promotion",
          code: normalizedCode,
          percent: promotionPercent,
          rewardKind: String(codePromotion.discountKind || "percent"),
          ...(codePromotion.distinctModels || ["gift", "freeShipping"].includes(String(codePromotion.discountKind)) ? { quantityOffer: {
            minQuantity: Number(codePromotion.minQuantity), minOrderMinor: Number(codePromotion.minOrderMinor || 0),
            discountKind: codePromotion.discountKind || "percent", discountAmountMinor: Number(codePromotion.discountAmountMinor || 0),
            distinctModels: Boolean(codePromotion.distinctModels), giftQuantity: Number(codePromotion.giftQuantity || 1),
            eligibleItemCodes: items.filter((row) => !setPrices.has(row.id) && Number(row.discount_percent || 0) <= 0 && campaignAppliesToItem(codePromotion, row)).map((row) => row.item_code),
          } } : {}),
        };
      }

      const birthday = !guest && customerPromotion ? birthdayWindow(customerPromotion.birthday) : null;
      if ((hasUndiscountedItems || hasSetBirthday) && birthday && customerPromotion) {
        const rewardId = `BDAY-${customerPromotion.client_code}-${birthday.year}`;
        birthdayReward = (birthdayState.data as Record<string, unknown>[]).find(
          (row) => String(row.id || "") === rewardId,
        ) || null;
        if (!birthdayReward) {
          birthdayReward = {
            id: rewardId,
            customerId: customerPromotion.client_code,
            type: "Birthday",
            discountPercent: Math.min(
              100,
              Math.max(0, Number(settings.birthdayDiscountPercent) || 30),
            ),
            startsAt: birthday.startsAt,
            expiresAt: birthday.expiresAt,
            status: "Active",
            usedCount: 0,
            createdAt: new Date().toISOString(),
          };
          birthdayState.data.unshift(birthdayReward);
        }
        const usage = await client.query<{ status: string }>(
          `SELECT status FROM birthday_discount_usage WHERE customer_user_id=$1 AND reward_year=$2 FOR SHARE`,
          [customerUserId, birthday.year],
        );
        const alreadyAllocated = usage.rows.some((row) => ["Used", "Reserved"].includes(row.status));
        if (!alreadyAllocated && String(birthdayReward.status || "Active") === "Active") {
          promotionPercent = Math.min(
            100,
            Math.max(0, Number(birthdayReward.discountPercent) || 30),
          );
          birthdayBenefit = {
            type: "Birthday",
            percent: promotionPercent,
            rewardId,
          };
        }
      }

      if (!guest && customerPromotion && isDartCardEnabled(settings) && (hasUndiscountedItems || setCardCodes.size)) {
        const nowMs = Date.now();
        appliedCard = (cardState.data as Record<string, unknown>[]).find((row) => {
          if (
            String(row.clientId || "") !== customerPromotion.client_code ||
            String(row.status || "") !== "Active" ||
            Boolean(row.isArchived) ||
            Boolean(row.isDeleted)
          ) return false;
          const limit = Number(row.itemLimit || row.purchasedLimit || 10);
          const used = Number(row.purchasedItems || 0);
          const reserved = Number(row.reservedItems || 0);
          const expiry = flexibleDateExpiry(row.expDate);
          return (limit - used - reserved - (extraCardReservations.get(String(row.cardId || row.id || "")) || 0) > 0 || setCardCodes.has(String(row.cardId || row.id || ""))) && (!expiry || expiry >= nowMs);
        }) || null;
        if (appliedCard) {
          const limit = Number(appliedCard.itemLimit || appliedCard.purchasedLimit || 10);
          cardRemainingItems = Math.max(
            0,
            limit - Number(appliedCard.purchasedItems || 0) - Number(appliedCard.reservedItems || 0) - (extraCardReservations.get(String(appliedCard.cardId || appliedCard.id || "")) || 0),
          );
          promotionPercent = Math.min(
            100,
            Math.max(
              0,
              Number(appliedCard.discountPercent ?? settings.dartCardDiscountPercent) || 40,
            ),
          );
          cardBenefit = {
            type: "Dart Card",
            percent: promotionPercent,
            cardId: String(appliedCard.cardId || appliedCard.id || ""),
          };
        }
      }

      if ((hasSetBirthday && !birthdayBenefit) || [...setCardCodes].some((code) => code !== cardBenefit?.cardId)) {
        throw new AppError(409, "SET_BENEFIT_CHANGED", "Set reward eligibility changed. Refresh the cart and add the Set again.");
      }
      const campaignLines = items.filter((row) => campaign && !setPrices.has(row.id)
        && Number(row.discount_percent || 0) <= 0 && campaignAppliesToItem(campaign!, row))
        .map((row) => ({ id: row.id, baseMinor: Number(row.selling_minor) }));
      const campaignFixed = campaign?.discountKind === "fixed" ? allocateFixedSaving(campaignLines, Number(campaign.discountAmountMinor))
        : campaign?.discountKind === "gift" ? allocateGiftSaving(campaignLines, Number(campaign.giftQuantity || 1))
        : new Map<string, number>();
      const priceCampaign = campaign?.discountKind !== "freeShipping" ? campaign : null;
      const manualGrant = !guest && customerUserId ? await activeManualDiscount(client, customerUserId) : null;
      const manualAllocations = allocateManualDiscount(manualGrant, items.filter((row) => !setPrices.has(row.id)
        && Number(row.discount_percent || 0) <= 0 && !(promotion && priceCampaign && campaignAppliesToItem(priceCampaign, row)))
        .map((row) => ({ id: row.id, baseMinor: Number(row.selling_minor) })));
      const manualBenefit: Record<string, unknown> | null = manualGrant && manualAllocations.size
        ? { type: "Manual", id: manualGrant.id, name: manualGrant.name, kind: manualGrant.kind,
          value: manualGrant.value, percent: manualGrant.kind === "percent" ? manualGrant.value / 100 : 0 } : null;
      const discountCode = resolvedCampaign.discountCode;
      const codeLines = discountCode ? items.filter(row =>
        !setPrices.has(row.id) && Number(row.discount_percent || 0) <= 0 &&
        !(priceCampaign && promotion && campaignAppliesToItem(priceCampaign,row)) &&
        !manualAllocations.has(row.id) &&
        codeAllowsLine(discountCode,{
          id: row.id,itemCode: row.item_code,modelId: row.model_id,category: row.category || "",
          sellingMinor: Number(row.selling_minor),modelDiscountPercent: Number(row.discount_percent || 0),isSet:false,
        })
      ).map(row => ({id: row.id,baseMinor: Number(row.selling_minor)})) : [];
      const codeAllocations = allocateCodeDiscount(discountCode,codeLines);
      // Rejected codes must never silently fall back to Birthday or Dart Card.
      if (discountCode && !codeAllocations.size)
        throw new AppError(409,"DISCOUNT_CODE_NO_SAVINGS","No pieces qualify after higher-priority discounts");
      const codeBenefit: Record<string, unknown> | null = discountCode && codeAllocations.size
        ? {type:"Discount Code",id:discountCode.id,code:discountCode.code,name:discountCode.name,
           kind:discountCode.kind,percent:discountCode.kind === "percent" ? discountCode.percent : 0}
        : null;
      let subtotalMinor = 0;
      let finalMinor = 0;
      let cardAppliedItems = 0;
      const itemSnapshots = items.map((row) => {
        const setPrice = setPrices.get(row.id);
        const sellingMinor = setPrice ? Number(setPrice.allocated_base_minor) : Number(row.selling_minor);
        const modelDiscountPercent = setPrice ? 0 : Number(row.discount_percent || 0);
        const manualMinor = manualAllocations.get(row.id);
        const campaignMinor = campaignFixed.get(row.id);
        const codeMinor = codeAllocations.get(row.id);
        const resolvedDiscount = campaignMinor !== undefined ? { percent: sellingMinor ? campaignMinor * 100 / sellingMinor : 0,
          source: "Campaign", reference: String(promotion!.code), consumesDartCardSlot: false } : manualMinor !== undefined ? { percent: sellingMinor ? manualMinor * 100 / sellingMinor : 0,
          source: "Manual", reference: manualGrant!.id, consumesDartCardSlot: false }
          : codeMinor !== undefined ? { percent: sellingMinor ? codeMinor * 100 / sellingMinor : 0,
          source: "Discount Code", reference: discountCode!.code, consumesDartCardSlot: false }
          : setPrice ? { percent: Number(setPrice.discount_percent), source: setPrice.discount_source, reference: setPrice.discount_reference || "", consumesDartCardSlot: false } : resolveItemDiscount(
          modelDiscountPercent,
          promotion && priceCampaign && campaignAppliesToItem(priceCampaign, row) ? promotion : birthdayBenefit || cardBenefit,
          cardRemainingItems - cardAppliedItems,
        );
        const effectiveDiscountPercent = resolvedDiscount.percent;
        const discountSource = resolvedDiscount.source;
        const discountReference = resolvedDiscount.reference || (discountSource === "Model" ? row.model_id : "");
        if (resolvedDiscount.consumesDartCardSlot) cardAppliedItems += 1;
        const finalUnitMinor = campaignMinor !== undefined ? sellingMinor - campaignMinor : manualMinor !== undefined ? sellingMinor - manualMinor : codeMinor !== undefined ? sellingMinor - codeMinor : setPrice ? Number(setPrice.allocated_final_minor) : finalModelPriceMinor(sellingMinor, effectiveDiscountPercent);
        subtotalMinor += sellingMinor;
        finalMinor += finalUnitMinor;
        return {
          row,
          sellingMinor,
          modelDiscountPercent,
          effectiveDiscountPercent,
          discountSource,
          discountReference,
          discountMinor: Math.max(0, sellingMinor - finalUnitMinor),
          finalUnitMinor,
          costMinor: Number(row.cost_snapshot_minor),
        };
      });
      const orderDiscountMinor = Math.max(0, subtotalMinor - finalMinor);
      const benefitDiscountMinor = itemSnapshots
        .filter((snapshot) => snapshot.discountSource !== "Model" && snapshot.discountSource !== "None")
        .reduce((sum, snapshot) => sum + snapshot.discountMinor, 0);
      const usedBenefits = [promotion, manualBenefit, codeBenefit, birthdayBenefit, cardBenefit].filter((benefit): benefit is Record<string, unknown> => {
        if (!benefit) return false;
        if (benefit.type === "Promotion" && campaign?.discountKind === "freeShipping") {
          benefit.percent = 0; benefit.discountMinor = shippingFeeMinor(settings); return true;
        }
        const source = benefit.type === "Promotion" ? "Campaign" : String(benefit.type);
        const lines = itemSnapshots.filter((snapshot) => snapshot.discountSource === source);
        if (!lines.length) return false;
        const rates = new Set(lines.map((line) => line.effectiveDiscountPercent));
        benefit.percent = rates.size === 1 ? lines[0]!.effectiveDiscountPercent : 0;
        benefit.discountMinor = lines.reduce((sum, snapshot) => sum + snapshot.discountMinor, 0)
          + (benefit.type === "Promotion" && campaign?.discountKind === "freeShipping" ? shippingFeeMinor(settings) : 0);
        return true;
      });
      promotion = usedBenefits.length > 1
        ? { type: "Mixed", percent: 0, discountMinor: benefitDiscountMinor, benefits: usedBenefits }
        : usedBenefits[0] || null;
      promotionPercent = Number(promotion?.percent || 0);
      const shippingMinor = campaign?.discountKind === "freeShipping" && usedBenefits.some(benefit => benefit.type === "Promotion") ? 0 : shippingFeeMinor(settings);
      const fingerprint = createHash("sha256").update(JSON.stringify({ customerUserId: guest ? null : customerUserId, reservationId, shippingMinor,
        lines: itemSnapshots.map((line) => [line.row.item_code,line.sellingMinor,line.finalUnitMinor,line.discountSource,line.discountReference]),
      })).digest("hex");
      return { itemSnapshots, subtotalMinor, finalMinor: finalMinor + shippingMinor, shippingMinor, orderDiscountMinor, promotion, promotionPercent,
        birthdayReward, appliedCard, birthdayState, cardState, fingerprint, discountCode,
        setItemIds: new Set(setPrices.keys()) };
  }

  private cartQuoteView(pricing: Awaited<ReturnType<CommerceService["checkoutPricing"]>>) {
    return { currency: "EGP", subtotalMinor: pricing.subtotalMinor, discountMinor: pricing.orderDiscountMinor,
      shippingMinor: pricing.shippingMinor, totalMinor: pricing.finalMinor, fingerprint: pricing.fingerprint,
      shippingOfferCode: orderBenefit(pricing.promotion, "Promotion")?.rewardKind === "freeShipping"
        ? String(orderBenefit(pricing.promotion, "Promotion")?.code || "") : null,
      lines: pricing.itemSnapshots.map((line) => ({ itemCode: line.row.item_code, modelId: line.row.model_id,
        color: line.row.color, size: line.row.size, isSet: pricing.setItemIds.has(line.row.id), baseMinor: line.sellingMinor, finalMinor: line.finalUnitMinor,
        discountSource: line.discountSource, discountPercent: line.effectiveDiscountPercent, discountReference: line.discountReference })),
    };
  }

  public async customerCartQuote(customerUserId: string | null, reservationId: string, promotionCode?: string, guestOwnerHash?: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (customerUserId) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dart:customer-rewards:${customerUserId}`]);
      else if (!guestOwnerHash) throw new AppError(403, "RESERVATION_OWNERSHIP_INVALID", "Reload your cart and try again");
      const scope = customerUserId ? `order.create:${customerUserId}` : `order.guest:${guestOwnerHash}`;
      const committed = await client.query<{ response_body: Record<string, unknown> }>(
        "SELECT response_body FROM idempotency_keys WHERE scope=$1 AND key_hash=$2 AND status='completed' AND expires_at>now()",
        [scope, createHash("sha256").update(`checkout-${reservationId}`).digest("hex")],
      );
      if (committed.rows[0]?.response_body) {
        await client.query("COMMIT");
        return { completedOrder: customerOrderView(committed.rows[0].response_body) };
      }
      await this.checkoutReservation(client, customerUserId, reservationId, guestOwnerHash);
      const items = await this.checkoutInventory(client, reservationId);
      const settings = await client.query<{ data: Record<string, unknown> }>("SELECT data FROM site_settings WHERE id='main' FOR SHARE");
      const pricing = await this.checkoutPricing(client, customerUserId, reservationId, items.rows, settings.rows[0]?.data || {}, promotionCode, !customerUserId);
      const incentives = await new PromotionService(this.pool).shoppingIncentives(client, customerUserId,
        items.rows.map(row => ({ itemCode: row.item_code, modelId: row.model_id, category: row.category || "", sellingMinor: Number(row.selling_minor),
          modelDiscountPercent: Number(row.discount_percent || 0), isSet: pricing.setItemIds.has(row.id) })),
        String(orderBenefit(pricing.promotion, "Promotion")?.code || "") || null);
      const cardIncentives = incentives.length ? [] : await cardGoalProgress(client, customerUserId, settings.rows[0]?.data || {},
        pricing.itemSnapshots.filter(line => line.finalUnitMinor > 0).length);
      await client.query("COMMIT");
      return { ...this.cartQuoteView(pricing), incentives: incentives.length ? incentives : cardIncentives };
    } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
    finally { client.release(); }
  }

  // Customer-only, read-only product price previews. Each product is evaluated as one standalone piece.
  public async customerCatalogPricePreview(customerUserId: string, modelIds: string[] = []) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dart:customer-rewards:${customerUserId}`]);
      const settings = (await client.query<{ data: Record<string, unknown> }>("SELECT data FROM site_settings WHERE id='main' FOR SHARE")).rows[0]?.data || {};
      const result = await client.query<LockedItem>(
        `SELECT COALESCE(i.id::text,'preview-'||m.model_id) AS id,COALESCE(i.item_code,'') AS item_code,
                m.model_id,m.name AS model_name,m.category,COALESCE(i.color,'') AS color,COALESCE(i.size,'') AS size,
                COALESCE(i.cost_snapshot_minor::text,'0') AS cost_snapshot_minor,m.selling_minor::text,m.discount_percent::text
           FROM catalog_models m LEFT JOIN LATERAL (
             SELECT id,item_code,color,size,cost_snapshot_minor FROM inventory_items
              WHERE model_id=m.model_id AND active AND NOT is_archived AND NOT is_deleted AND lower(status)='in stock'
              ORDER BY created_at,id LIMIT 1
           ) i ON true
          WHERE m.active AND NOT m.is_archived AND NOT m.is_deleted
            AND (cardinality($2::text[])=0 OR m.model_id=ANY($2::text[]))
          ORDER BY m.created_at DESC,m.model_id LIMIT 120`, [customerUserId, modelIds]);
      const customer = (await client.query<{ client_code: string; birthday: string | null }>(
        "SELECT client_code,birthday::text FROM customers WHERE user_id=$1 FOR SHARE", [customerUserId],
      )).rows[0];
      if (!customer) throw new AppError(404, "CUSTOMER_NOT_FOUND", "Customer account not found");
      const domains = await client.query<{ domain: string }>(
        "SELECT domain FROM dashboard_domain_state WHERE domain IN ('birthday_rewards','cards','promotions') FOR SHARE");
      const states = new Map<string, unknown[]>();
      for (const row of domains.rows) states.set(row.domain,
        await readRelationalDashboardDomain(client, row.domain as "birthday_rewards" | "cards" | "promotions"));
      const birthdayRows = states.get("birthday_rewards") || [], cards = states.get("cards") || [];
      const campaigns = await new PromotionService(this.pool).previewProductCampaignsInTransaction(client, customerUserId,
        result.rows.map(row => ({ itemCode: row.item_code, modelId: row.model_id, category: row.category || "",
          sellingMinor: Number(row.selling_minor), modelDiscountPercent: Number(row.discount_percent || 0), isSet: false })));
      const manualGrant = await activeManualDiscount(client, customerUserId);
      const birthday = birthdayWindow(customer.birthday);
      let birthdayPercent = 0;
      if (birthday) {
        const rewardId = `BDAY-${customer.client_code}-${birthday.year}`;
        const reward = birthdayRows.find(row => String((row as Record<string, unknown>).id || "") === rewardId) as Record<string, unknown> | undefined;
        const usage = await client.query<{ status: string }>(
          "SELECT status FROM birthday_discount_usage WHERE customer_user_id=$1 AND reward_year=$2", [customerUserId, birthday.year]);
        const used = usage.rows.some(row => ["Used", "Reserved"].includes(row.status));
        if (!used && (!reward || String(reward.status || "Active") === "Active"))
          birthdayPercent = Math.min(100, Math.max(0, Number(reward?.discountPercent ?? settings.birthdayDiscountPercent) || 30));
      }
      let cardPercent = 0;
      if (isDartCardEnabled(settings)) {
        const held = await client.query<{ card_code: string; pieces: string }>(
          `SELECT card_code,sum(pieces)::text AS pieces FROM (
             SELECT card_code,piece_count AS pieces FROM set_loyalty_cart_reservations WHERE customer_user_id=$1 AND expires_at>now()
             UNION ALL
             SELECT slu.card_code,slu.piece_count-slu.returned_piece_count FROM set_loyalty_usage slu JOIN orders o ON o.id=slu.order_id
              WHERE o.customer_user_id=$1 AND slu.status='Reserved' AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(dart_order_benefits(o.promotion)) benefit
                 WHERE benefit->>'type'='Dart Card' AND benefit->>'cardId'=slu.card_code
              )
           ) claims GROUP BY card_code`, [customerUserId]);
        const reserved = new Map(held.rows.map(row => [row.card_code, Number(row.pieces)])), now = Date.now();
        const card = cards.find(raw => {
          const row = raw as Record<string, unknown>;
          if (String(row.clientId || "") !== customer.client_code || String(row.status || "") !== "Active" || row.isArchived || row.isDeleted) return false;
          const limit = Number(row.itemLimit || row.purchasedLimit || 10), used = Number(row.purchasedItems || 0), heldItems = Number(row.reservedItems || 0);
          const expiry = flexibleDateExpiry(row.expDate);
          return limit-used-heldItems-(reserved.get(String(row.cardId || row.id || "")) || 0)>0 && (!expiry || expiry>=now);
        }) as Record<string, unknown> | undefined;
        if (card) cardPercent = Math.min(100, Math.max(0, Number(card.discountPercent ?? settings.dartCardDiscountPercent) || 40));
      }
      const prices = result.rows.map(row => {
        const originalPriceMinor = Math.max(0, Number(row.selling_minor) || 0), modelPercent = Math.min(100, Math.max(0, Number(row.discount_percent) || 0));
        let discountPercent = 0, discountSource = "None", finalPriceMinor = originalPriceMinor;
        if (modelPercent > 0) { discountPercent = modelPercent; discountSource = "Model"; }
        else {
          const campaign = campaigns.get(row.model_id);
          if (campaign) { discountPercent = campaign.percent; discountSource = "Campaign"; }
          else {
            const manual = allocateManualDiscount(manualGrant, [{ id: row.model_id, baseMinor: originalPriceMinor }]).get(row.model_id);
            if (manual) { discountPercent = originalPriceMinor ? manual*100/originalPriceMinor : 0; discountSource = "Manual"; finalPriceMinor = originalPriceMinor-manual; }
            else if (birthdayPercent > 0) { discountPercent = birthdayPercent; discountSource = "Birthday"; }
            else if (cardPercent > 0) { discountPercent = cardPercent; discountSource = "Dart Card"; }
          }
        }
        if (finalPriceMinor === originalPriceMinor && discountPercent > 0)
          finalPriceMinor = Math.max(0, Math.round(originalPriceMinor*(1-discountPercent/100)));
        return { modelId: row.model_id, originalPriceMinor, finalPriceMinor, discountPercent, discountSource };
      });
      await client.query("COMMIT");
      return { currency: "EGP", prices };
    } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
    finally { client.release(); }
  }

  public async checkout(
    customerUserId: string | null,
    input: CheckoutInput,
    requestId: string,
    guestOwnerHash?: string,
    idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      if (!idempotencyKey) {
        throw new AppError(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key is required");
      }
      const guest = !customerUserId;
      if (guest && !guestOwnerHash) throw new AppError(403, "RESERVATION_OWNERSHIP_INVALID", "Reload your cart and try again");
      const scope = guest ? `order.guest:${guestOwnerHash}` : `order.create:${customerUserId}`;
      const keyHash = createHash("sha256").update(idempotencyKey).digest("hex");
      const requestHash = createHash("sha256")
        .update(JSON.stringify({ customerUserId, input }))
        .digest("hex");
      const insertedKey = await client.query<{ id: string }>(
        `INSERT INTO idempotency_keys (scope, key_hash, request_hash, expires_at)
         VALUES ($1,$2,$3,now() + interval '24 hours')
         ON CONFLICT (scope, key_hash) DO NOTHING
         RETURNING id::text`,
        [scope, keyHash, requestHash],
      );
      if (!insertedKey.rows.length) {
        const existingKey = await client.query<{
          request_hash: string;
          status: string;
          response_body: Record<string, unknown> | null;
        }>(
          `SELECT request_hash, status, response_body
             FROM idempotency_keys
            WHERE scope=$1 AND key_hash=$2 AND expires_at > now()
            FOR UPDATE`,
          [scope, keyHash],
        );
        const existing = existingKey.rows[0];
        if (!existing) {
          throw new AppError(409, "IDEMPOTENCY_KEY_EXPIRED", "Retry checkout with a new idempotency key");
        }
        // Older HTTP middleware inserted the selected automatic code before hashing.
        // Accept that exact legacy body too; all customer/contact/address fields must still match.
        const cachedCode = String(existing.response_body?.promotionCode || "");
        const { acceptPriceChanges, ...legacyFields } = input;
        const legacyAutoHash = !input.promotionCode && !input.quoteFingerprint && input.expectedTotalMinor === undefined && cachedCode
          ? createHash("sha256").update(JSON.stringify({ customerUserId, input: {
              ...legacyFields, promotionCode: cachedCode,
              ...(acceptPriceChanges !== undefined ? { acceptPriceChanges } : {}),
            } })).digest("hex") : null;
        if (existing.request_hash !== requestHash && existing.request_hash !== legacyAutoHash) {
          throw new AppError(409, "IDEMPOTENCY_KEY_REUSED", "Idempotency key was already used for different checkout data");
        }
        if (existing.status === "completed" && existing.response_body) {
          await client.query("COMMIT");
          return customerOrderView(existing.response_body);
        }
        throw new AppError(409, "CHECKOUT_IN_PROGRESS", "This checkout is already being processed");
      }

      if (guest) {
        // Non-locking ownership preflight; recheck under the common lock order
        // below. Never lock a reservation before the customer's reward lock.
        const owned = await client.query("SELECT 1 FROM cart_reservations WHERE id=$1 AND source='cart' AND customer_user_id IS NULL AND guest_owner_hash=$2 AND expires_at>now()", [input.reservationId, guestOwnerHash]);
        if (!owned.rows.length) throw new AppError(403, "RESERVATION_OWNERSHIP_INVALID", "Reload your cart and try again");
        customerUserId = await guestCheckoutCustomer(client, {
          ...input.contact, country: input.address.country, governorate: input.address.governorate,
        });
      }
      if (!customerUserId) throw new AppError(422, "CUSTOMER_DETAILS_INVALID", "Check your checkout details");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dart:customer-rewards:${customerUserId}`]);
      if (guest) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dart:cart:${input.reservationId}`]);
        await this.checkoutReservation(client, null, input.reservationId, guestOwnerHash);
      }
      await this.releaseExpired(client);
      const reservation = await this.checkoutReservation(client, customerUserId, input.reservationId, guestOwnerHash, true);
      const itemResult = await this.checkoutInventory(client, input.reservationId);

      const settingsResult = await client.query<{ data: Record<string, unknown> }>(
        "SELECT data FROM site_settings WHERE id='main' FOR SHARE",
      );
      const settings = settingsResult.rows[0]?.data || {};
      const shippingPartners=(Array.isArray(settings.shippingCompanies)?settings.shippingCompanies:[]) as CheckoutShippingCompany[];
      const hasDeliveryCoordinates = input.address.latitude !== undefined && input.address.longitude !== undefined;
      if(String(input.address.country).trim().toLowerCase()!=="egypt" ||
         (hasDeliveryCoordinates && !isInsideEgyptEnvelope(input.address.latitude,input.address.longitude))) {
        throw new AppError(422,"DELIVERY_LOCATION_OUTSIDE_EGYPT",
          "Delivery coordinates and country must be inside Egypt.");
      }
      if(!checkoutEligibleCompanies(shippingPartners,{
        governorate:input.address.governorate,
        city:input.address.city,
        coverageArea:input.address.coverageArea,
        area:input.address.area,
      },(settings.blockedGovernorates || []) as string[]).length) {
        throw new AppError(422,"DELIVERY_REGION_UNAVAILABLE",
          "No active shipping company currently covers the selected delivery location.");
      }
      if (hasDeliveryCoordinates && !matchesDeliveryGovernorate(input.address.governorate, input.address.latitude, input.address.longitude)) {
        throw new AppError(422, "DELIVERY_GOVERNORATE_MISMATCH",
          "The map pin must be inside the selected governorate. Verify the delivery location again.");
      }
      const configuredCourierFee = Number(
        settings.courierFeePerOrder ?? settings.deliveryCostPerPiece,
      );
      const courierFeePerOrderMinor = Math.round(
        Math.max(
          0,
          Number.isFinite(configuredCourierFee)
            ? configuredCourierFee
            : 100,
        ) * 100,
      );
      const pricing = await this.checkoutPricing(client, customerUserId, input.reservationId, itemResult.rows, settings, input.promotionCode, guest);
      const { itemSnapshots, subtotalMinor, finalMinor, shippingMinor, orderDiscountMinor, promotion, promotionPercent,
        birthdayReward, appliedCard, birthdayState, cardState, discountCode } = pricing;
      if (input.quoteFingerprint && input.quoteFingerprint !== pricing.fingerprint) {
        throw new AppError(409, "PRICE_CHANGED", "Cart pricing changed. Review the current total before confirming.", {
          changes: [{ previousUnitPrice: Number(input.expectedTotalMinor || 0) / 100, currentUnitPrice: finalMinor / 100 }],
          ...(guest ? { quote: this.cartQuoteView(pricing) } : {}),
        });
      }
      const reservedPricing = Array.isArray(reservation.pricing_snapshot)
        ? reservation.pricing_snapshot
        : [];
      const priceChanges = detectCartPriceChanges(
        reservedPricing,
        itemResult.rows.filter((row) => !pricing.setItemIds.has(row.id)),
        0,
      );
      if (priceChanges.length && !input.acceptPriceChanges) {
        throw new AppError(
          409,
          "PRICE_CHANGED",
          "One or more cart prices changed. Review and confirm the current prices before checkout.",
          { changes: priceChanges },
        );
      }

      // The representative is paid once per order, not once per item.
      // Item cost already includes this allocation, so Finance must not add it again.
      const deliveryCostMinor = courierFeePerOrderMinor;

      const orderResult = await client.query<{ id: string; order_code: string; created_at: Date }>(
        `INSERT INTO orders (
           customer_user_id, subtotal_minor, order_discount_minor, final_minor,
           delivery_cost_minor, shipping_fee_minor, promotion, contact_snapshot, delivery_address,
           delivery_notes, order_source, legacy
         ) VALUES ($1,$2,$3,$4,$5,$11,$6::jsonb,$7::jsonb,$8::jsonb,$9,'Website',$10::jsonb)
         RETURNING id, order_code, created_at`,
        [
          customerUserId,
          subtotalMinor,
          orderDiscountMinor,
          finalMinor,
          deliveryCostMinor,
          promotion ? JSON.stringify(promotion) : null,
          JSON.stringify(input.contact),
          JSON.stringify(input.address),
          input.deliveryNotes || "",
          JSON.stringify({
            returnPolicySnapshot: snapshotReturnPeriods(settings),
            reservationId: input.reservationId,
            birthdayRewardId: orderBenefit(promotion, "Birthday")?.rewardId || "",
            dartCardId: orderBenefit(promotion, "Dart Card")?.cardId || "",
            promotionCode: orderBenefit(promotion, "Promotion")?.code || "",
            discountCode: orderBenefit(promotion, "Discount Code")?.code || "",
          }),
          shippingMinor,
        ],
      );
      const order = orderResult.rows[0]!;
      if (discountCode && orderBenefit(promotion, "Discount Code")) {
        await new DiscountCodeService(this.pool).reserveInTransaction(
          client,discountCode,customerUserId,order.id,
          Number(orderBenefit(promotion, "Discount Code")?.discountMinor || 0),
        );
      }

      await consumeManualDiscount(client, orderBenefit(promotion, "Manual"), customerUserId, order.id, "customer", customerUserId, requestId);

      await this.refreshCodRiskForOrder(
        client,
        order.id,
        customerUserId,
        finalMinor,
        {
          preserveVerification: false,
          actorType: "customer",
          actorId: customerUserId,
          requestId,
          reason: "ORDER_CREATED",
        },
      );

      if (orderBenefit(promotion, "Birthday") && birthdayReward) {
        birthdayReward.status = "Reserved";
        birthdayReward.orderId = order.order_code;
        birthdayReward.reservedAt = new Date().toISOString();
        await client.query(
          `UPDATE dashboard_domain_state
              SET data=$2::jsonb, version=$3, updated_at=now()
            WHERE domain=$1`,
          [
            "birthday_rewards",
            JSON.stringify(birthdayState.data),
            birthdayState.version + 1,
          ],
        );
      }

      if (orderBenefit(promotion, "Dart Card") && appliedCard) {
        const dartCardSnapshots = itemSnapshots.filter(
          (snapshot) => snapshot.discountSource === "Dart Card",
        );
        const reservedItems = Number(appliedCard.reservedItems || 0) + dartCardSnapshots.length;
        appliedCard.reservedItems = reservedItems;
        const reservedOrders = Array.isArray(appliedCard.reservedOrders)
          ? appliedCard.reservedOrders as Record<string, unknown>[]
          : [];
        reservedOrders.push({
          orderId: order.order_code,
          itemCount: dartCardSnapshots.length,
          itemCodes: dartCardSnapshots.map((snapshot) => snapshot.row.item_code),
          reservedAt: new Date().toISOString(),
        });
        appliedCard.reservedOrders = reservedOrders;
        await client.query(
          `UPDATE dashboard_domain_state
              SET data=$2::jsonb, version=$3, updated_at=now()
            WHERE domain=$1`,
          [
            "cards",
            JSON.stringify(cardState.data),
            cardState.version + 1,
          ],
        );
      }

      for (const snapshot of itemSnapshots) {
        const row = snapshot.row;
        await client.query(
          `INSERT INTO order_items (
             order_id, inventory_item_id, item_code, model_id, model_name, color, size,
             original_unit_minor, model_discount_percent, final_unit_minor, cost_snapshot_minor,
             discount_source, discount_percent, discount_minor, discount_reference
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
            order.id,
            row.id,
            row.item_code,
            row.model_id,
            row.model_name,
            row.color,
            row.size,
            snapshot.sellingMinor,
            snapshot.modelDiscountPercent,
            snapshot.finalUnitMinor,
            snapshot.costMinor,
            snapshot.discountSource,
            snapshot.effectiveDiscountPercent,
            snapshot.discountMinor,
            snapshot.discountReference || null,
          ],
        );
      }

      const inventoryUpdate = await client.query(
        `UPDATE inventory_items
            SET status='Processing/Held',
                order_id=$2,
                cart_reservation_id=NULL,
                reservation_until=NULL,
                version=version+1,
                updated_at=now()
          WHERE cart_reservation_id=$1`,
        [input.reservationId, order.order_code],
      );
      if ((inventoryUpdate.rowCount ?? 0) !== itemSnapshots.length) {
        throw new AppError(409, "RESERVATION_CHANGED", "Reserved inventory changed during checkout");
      }

      let waitlistConversions = 0;
      for (const snapshot of guest ? [] : itemSnapshots) {
        const row = snapshot.row;
        const conversion = await client.query<{ id: string }>(
          `WITH candidate AS (
             SELECT w.id
               FROM waitlist_entries w
              WHERE w.customer_user_id=$1
                AND w.status='confirmed'
                AND w.model_id=$2
                AND w.size=$3
                AND (
                  w.desired_color=$4
                  OR EXISTS (
                    SELECT 1
                      FROM waitlist_allocations wa
                     WHERE wa.waitlist_entry_id=w.id
                       AND wa.offered_color=$4
                  )
                )
              ORDER BY w.confirmed_at DESC NULLS LAST,w.requested_at DESC,w.id
              LIMIT 1
              FOR UPDATE
           )
           UPDATE waitlist_entries w
              SET status='converted',
                  converted_at=now(),
                  converted_order_code=$5,
                  reserved_until=NULL,
                  version=w.version+1,
                  updated_at=now()
             FROM candidate c
            WHERE w.id=c.id
            RETURNING w.id::text`,
          [customerUserId, row.model_id, row.size, row.color, order.order_code],
        );
        const convertedId = conversion.rows[0]?.id;
        if (!convertedId) continue;
        waitlistConversions += 1;
        await client.query(
          `UPDATE waitlist_allocations
              SET status='converted',
                  converted_at=now(),
                  converted_order_code=$2,
                  version=version+1,
                  updated_at=now()
            WHERE waitlist_entry_id=$1
              AND status IN ('cart','confirmed','expired')`,
          [convertedId, order.order_code],
        );
        await client.query(
          `INSERT INTO audit_logs (
             actor_type,actor_id,action,entity_type,entity_id,request_id,metadata
           ) VALUES (
             'customer',$1,'WAITLIST_CONVERTED_TO_ORDER','waitlist',$2,$3,$4::jsonb
           )`,
          [
            customerUserId,
            convertedId,
            requestId,
            JSON.stringify({
              orderCode: order.order_code,
              itemCode: row.item_code,
              fallbackMatch: true,
            }),
          ],
        );
      }
      if (waitlistConversions > 0) {
        await client.query(
          "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='waiting'",
        );
      }

      await client.query("DELETE FROM cart_reservations WHERE id=$1", [input.reservationId]);

      await client.query(
        `INSERT INTO order_events (
           order_id, event_type, from_status, to_status, actor_type, actor_id, metadata
         ) VALUES ($1,'ORDER_CREATED',NULL,'New','customer',$2,$3::jsonb)`,
        [order.id, customerUserId, JSON.stringify({ requestId, guestCheckout: guest })],
      );
      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id, metadata
         ) VALUES ('customer',$1,'ORDER_CREATED','orders',$2,$3,$4::jsonb)`,
        [
          customerUserId,
          order.id,
          requestId,
          JSON.stringify({ orderCode: order.order_code, itemCount: itemSnapshots.length, guestCheckout: guest }),
        ],
      );
      // Flush deferred Set allocations before queueing email or caching the customer reply.
      await client.query("SET CONSTRAINTS order_items_set_order_reconcile IMMEDIATE");
      await queueOrderNotifications(client, order.id, "order.created");
      await queueOrderConfirmation(client, order.id);
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
      );
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='orders'",
      );
      const checkoutResponse = {
        id: order.id,
        orderId: order.order_code,
        status: "New",
        createdAt: order.created_at.toISOString(),
        totalProducts: itemSnapshots.length,
        totalPrice: subtotalMinor / 100,
        discount: promotionPercent,
        orderLevelDiscountAmount: orderDiscountMinor / 100,
        finalAmount: finalMinor / 100,
        shippingFee: shippingMinor / 100,
        deliveryCost: deliveryCostMinor / 100,
        courierFee: deliveryCostMinor / 100,
        courierFeePerOrder: courierFeePerOrderMinor / 100,
        promotionType: promotion?.type || "",
        promotionCode: String(orderBenefit(promotion, "Promotion")?.code || ""),
        discountCode: String(orderBenefit(promotion, "Discount Code")?.code || ""),
        birthdayRewardId: String(orderBenefit(promotion, "Birthday")?.rewardId || ""),
        dartCardId: String(orderBenefit(promotion, "Dart Card")?.cardId || ""),
        paymentMethod: "Cash on Delivery",
        paymentStatus: "Unpaid",
        items: itemSnapshots.map((snapshot) => snapshot.row.item_code),
        priceSnapshot: itemSnapshots.map((snapshot) => ({
          itemId: snapshot.row.id,
          itemCode: snapshot.row.item_code,
          modelCode: snapshot.row.model_id,
          name: snapshot.row.model_name,
          color: snapshot.row.color,
          size: snapshot.row.size,
          qty: 1,
          originalUnitPrice: snapshot.sellingMinor / 100,
          discountPercent: snapshot.effectiveDiscountPercent,
          discountAmount: (snapshot.sellingMinor - snapshot.finalUnitMinor) / 100,
          discountSource: snapshot.discountSource,
          discountReference: snapshot.discountReference,
          finalUnitPrice: snapshot.finalUnitMinor / 100,
        })),
        ...input.contact,
        ...input.address,
        deliveryNotes: input.deliveryNotes || "",
      };
      await client.query(
        `UPDATE idempotency_keys
            SET status='completed', response_code=201, response_body=$3::jsonb, updated_at=now()
          WHERE scope=$1 AND key_hash=$2`,
        [scope, keyHash, JSON.stringify(checkoutResponse)],
      );
      await client.query("COMMIT");
      // Customer-facing response is always redacted; internal ledger remains unchanged.
      return customerOrderView(checkoutResponse);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  public async adminLiveOperations(): Promise<{
    capturedAt: string;
    totals: {
      totalOrders: number;
      deliveredOrders: number;
      deliveringNow: number;
      activeRepresentatives: number;
    };
    representatives: Record<string, unknown>[];
    orders: Record<string, unknown>[];
  }> {
    return readAdminLiveOperations(this.pool);
  }

  public async adminLiveRouteState(
    actorId: string,
    orderRef: string,
    state: "current" | "upcoming" | "waiting" | "problem",
    note: string,
    requestId: string,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Acquire the same per-representative route lock before locking an order row
      // to avoid deadlocking a concurrent courier Start request.
      const assignment = await client.query<{ representative_user_id: string | null }>(
        `SELECT representative_user_id::text
           FROM orders
          WHERE (id::text=$1 OR order_code=$1)
            AND NOT is_deleted AND NOT is_archived
          LIMIT 1`, [orderRef],
      );
      if (assignment.rows[0]?.representative_user_id) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",
          [`dart:representative-route:${assignment.rows[0].representative_user_id}`]);
      }
      const orderResult = await client.query<{
        id: string;
        order_code: string;
        representative_user_id: string | null;
        status: string;
      }>(
        `SELECT id::text, order_code, representative_user_id::text, status
           FROM orders
          WHERE (id::text=$1 OR order_code=$1)
            AND NOT is_deleted
            AND NOT is_archived
          LIMIT 1
          FOR UPDATE`,
        [orderRef],
      );
      const order = orderResult.rows[0];
      if (!order || !order.representative_user_id) {
        throw new AppError(404, "LIVE_ORDER_NOT_FOUND", "Assigned live order not found");
      }
      if (assignment.rows[0]?.representative_user_id !== order.representative_user_id) {
        throw new AppError(409, "LIVE_ROUTE_ASSIGNMENT_CHANGED", "Order assignment changed. Refresh and retry.");
      }
      if (!["Out With Representative", "Representative On The Way"].includes(order.status)) {
        throw new AppError(409, "LIVE_ORDER_STATE_INVALID", "Only active assigned orders can change live route state");
      }

      if (state === "current") {
        const previousCurrent = await client.query<{ id: string; order_code: string }>(
          `SELECT id::text, order_code
             FROM orders
            WHERE representative_user_id=$1
              AND status='Representative On The Way'
              AND id<>$2::uuid
              AND NOT is_deleted
              AND NOT is_archived
            FOR UPDATE`,
          [order.representative_user_id, order.id],
        );
        if (previousCurrent.rows.length) {
          await client.query(
            `UPDATE orders
                SET status='Out With Representative',
                    delivery_started_at=NULL,
                    version=version+1,
                    updated_at=now()
              WHERE id = ANY($1::uuid[])`,
            [previousCurrent.rows.map((row) => row.id)],
          );
          await client.query(
            `UPDATE delivery_route_stops
                SET route_state='upcoming', updated_at=now()
              WHERE representative_user_id=$1
                AND order_id = ANY($2::uuid[])`,
            [order.representative_user_id, previousCurrent.rows.map((row) => row.id)],
          );
        }
        await client.query(
          `UPDATE orders
              SET status='Representative On The Way',
                  delivery_started_at=COALESCE(delivery_started_at,now()),
                  version=version+1,
                  updated_at=now()
            WHERE id=$1`,
          [order.id],
        );
      } else if (order.status === "Representative On The Way") {
        await client.query(
          `UPDATE orders
              SET status='Out With Representative',
                  delivery_started_at=NULL,
                  version=version+1,
                  updated_at=now()
            WHERE id=$1`,
          [order.id],
        );
      }

      if (state === "current") {
        await client.query(
          `UPDATE delivery_route_stops
              SET route_state='upcoming', updated_at=now()
            WHERE representative_user_id=$1
              AND route_state='current'
              AND order_id<>$2::uuid`,
          [order.representative_user_id, order.id],
        );
      }
      await client.query(
        `INSERT INTO delivery_route_stops (
           representative_user_id,order_id,sequence_number,route_state,note,
           started_at,completed_at,updated_at
         ) VALUES (
           $1,$2,
           COALESCE((SELECT MAX(sequence_number)+1 FROM delivery_route_stops WHERE representative_user_id=$1),1),
           $3,$4,
           CASE WHEN $3='current' THEN now() ELSE NULL END,
           NULL,now()
         )
         ON CONFLICT (representative_user_id,order_id) DO UPDATE SET
           route_state=EXCLUDED.route_state,
           note=EXCLUDED.note,
           started_at=CASE WHEN EXCLUDED.route_state='current'
             THEN COALESCE(delivery_route_stops.started_at,now())
             ELSE delivery_route_stops.started_at END,
           updated_at=now()`,
        [order.representative_user_id, order.id, state, note || null],
      );

      await client.query(
        `INSERT INTO audit_logs (
           actor_type,actor_id,action,entity_type,entity_id,request_id,metadata
         ) VALUES ('staff',$1,'LIVE_ROUTE_STATE_CHANGED','orders',$2,$3,$4::jsonb)`,
        [
          actorId,
          order.order_code,
          requestId,
          JSON.stringify({ state, note, representativeId: order.representative_user_id }),
        ],
      );
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='orders'",
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  public async reorderLiveRoute(
    actorId: string,
    representativeUserId: string,
    orderCodes: string[],
    requestId: string,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const activeResult = await client.query<{ id: string; order_code: string }>(
        `SELECT id::text, order_code
           FROM orders
          WHERE representative_user_id=$1
            AND status NOT IN ('Delivered','Cancelled','Refused','Returned')
            AND NOT is_deleted
            AND NOT is_archived
          FOR UPDATE`,
        [representativeUserId],
      );
      const activeCodes = new Set(activeResult.rows.map((row) => row.order_code));
      if (
        orderCodes.length !== activeCodes.size ||
        new Set(orderCodes).size !== orderCodes.length ||
        orderCodes.some((code) => !activeCodes.has(code))
      ) {
        throw new AppError(
          409,
          "LIVE_ROUTE_ORDER_MISMATCH",
          "Route ordering must contain every currently active assigned order exactly once",
        );
      }
      const byCode = new Map(activeResult.rows.map((row) => [row.order_code, row.id]));
      for (let index = 0; index < orderCodes.length; index += 1) {
        const code = orderCodes[index]!;
        await client.query(
          `INSERT INTO delivery_route_stops (
             representative_user_id,order_id,sequence_number,route_state,manually_ordered,updated_at
           ) VALUES (
             $1,$2,$3,
             CASE WHEN (SELECT status FROM orders WHERE id=$2::uuid)='Representative On The Way'
               THEN 'current' ELSE 'upcoming' END,
             true,now()
           )
           ON CONFLICT (representative_user_id,order_id) DO UPDATE SET
             sequence_number=EXCLUDED.sequence_number,
             manually_ordered=true,
             updated_at=now()`,
          [representativeUserId, byCode.get(code), index + 1],
        );
      }
      await client.query(
        `INSERT INTO audit_logs (
           actor_type,actor_id,action,entity_type,entity_id,request_id,metadata
         ) VALUES ('staff',$1,'LIVE_ROUTE_REORDERED','representatives',$2,$3,$4::jsonb)`,
        [actorId, representativeUserId, requestId, JSON.stringify({ orderCodes })],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  public async representativeWork(
    representativeUserId: string,
  ): Promise<{ orders: Record<string, unknown>[]; returns: Record<string, unknown>[] }> {
    const approved = await this.pool.query(
      "SELECT 1 FROM representatives WHERE user_id=$1 AND approval_status='approved'",
      [representativeUserId],
    );
    if (!approved.rowCount) {
      throw new AppError(403, "REPRESENTATIVE_UNAVAILABLE", "Representative account is not active");
    }
    return readRepresentativeWork(this.pool, representativeUserId);
  }

  public async updateRepresentativeLocation(
    representativeUserId: string,
    latitude: number,
    longitude: number,
    accuracyMeters: number | null,
    sampledAt?: string,
  ): Promise<{ updatedAt: string; accepted: boolean }> {
    const sampleTime = sampledAt ? new Date(sampledAt) : new Date();
    // A representative's trip and customer destinations are Egypt-only.
    // This also blocks null-island and obviously fabricated global positions.
    if (!isInsideEgyptEnvelope(latitude, longitude)) {
      throw new AppError(422, "REP_LOCATION_OUTSIDE_EGYPT", "Courier location must be inside Egypt");
    }
    const age = Date.now() - sampleTime.getTime();
    if (!Number.isFinite(age) || age > 120_000 || age < -30_000) {
      throw new AppError(422, "LOCATION_SAMPLE_STALE", "Send a recent GPS reading");
    }
    // EXISTS keeps work authorization bounded; never download the entire returns domain for a GPS update.
    const active = await this.pool.query<{ active: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM orders o
          JOIN representatives r ON r.user_id=o.representative_user_id
            AND r.approval_status='approved'
          WHERE o.representative_user_id=$1
            AND o.status='Representative On The Way'
            AND NOT o.is_deleted AND NOT o.is_archived
       ) OR EXISTS (
         SELECT 1 FROM return_requests rr
         JOIN representatives r ON r.user_id=$1 AND r.approval_status='approved'
          WHERE rr.representative_id IN ($1::text, r.representative_code)
            AND rr.status='Pickup On The Way'
            AND COALESCE(rr.payload->>'isDeleted','false') <> 'true'
            AND COALESCE(rr.payload->>'isArchived','false') <> 'true'
       ) AS active`,
      [representativeUserId],
    );
    if (!active.rows[0]?.active) {
      throw new AppError(409, "NO_ACTIVE_TRIP", "Start an assigned delivery or pickup before sharing location");
    }
    // Reject clear GPS teleportation before overwriting the last accepted fix.
    // A very generous speed limit avoids rejecting normal urban vehicle movement
    // and only applies when both readings are accurate and recent.
    const previous = await this.pool.query<{
      latitude: number; longitude: number; accuracy_meters: number | null; updated_at: Date;
    }>(
      "SELECT latitude, longitude, accuracy_meters, updated_at FROM representative_locations WHERE representative_user_id=$1",
      [representativeUserId],
    );
    const last = previous.rows[0];
    if (last && accuracyMeters !== null && accuracyMeters <= 50 &&
        last.accuracy_meters !== null && Number(last.accuracy_meters) <= 50) {
      const seconds = (sampleTime.getTime() - last.updated_at.getTime()) / 1000;
      const displacementMetres = distanceKm(
        latitude, longitude, Number(last.latitude), Number(last.longitude),
      ) * 1000;
      if (seconds >= 5 && seconds <= 120 && displacementMetres > 500 &&
          displacementMetres / seconds > 120) {
        throw new AppError(422, "REP_LOCATION_IMPLAUSIBLE",
          "GPS changed location too quickly; obtain a stable reading before continuing");
      }
    }
    const result = await this.pool.query<{ updated_at: Date }>(
      `INSERT INTO representative_locations (
         representative_user_id, latitude, longitude, accuracy_meters, updated_at
       ) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (representative_user_id) DO UPDATE SET
         latitude=EXCLUDED.latitude,
         longitude=EXCLUDED.longitude,
         accuracy_meters=EXCLUDED.accuracy_meters,
         updated_at=EXCLUDED.updated_at
       WHERE representative_locations.updated_at <= EXCLUDED.updated_at - interval '5 seconds'
       RETURNING updated_at`,
      [representativeUserId, latitude, longitude, accuracyMeters, sampleTime],
    );
    return { updatedAt: (result.rows[0]?.updated_at || sampleTime).toISOString(), accepted: Boolean(result.rowCount) };
  }

  public async representativeOrderAction(
    representativeUserId: string,
    orderCode: string,
    action: "start" | "cancel" | "delivered" | "waiting" | "problem",
  ): Promise<Record<string, unknown>> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize every route mutation by this courier, including two rapid Start clicks.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",
        [`dart:representative-route:${representativeUserId}`]);
      const approved = await client.query(
        "SELECT 1 FROM representatives WHERE user_id=$1 AND approval_status='approved' FOR SHARE",
        [representativeUserId],
      );
      if (!approved.rowCount) {
        throw new AppError(403, "REPRESENTATIVE_UNAVAILABLE", "Representative account is not active");
      }
      const orderResult = await client.query<{
        id: string;
        status: string;
        promotion: Record<string, unknown> | null;
        delivery_address: Record<string, unknown>;
        payment_method: string;
        final_minor: string;
      }>(
        `SELECT id::text, status, promotion, delivery_address,
                payment_method, final_minor::text
           FROM orders
          WHERE order_code=$1
            AND representative_user_id=$2
            AND NOT is_deleted
            AND NOT is_archived
          FOR UPDATE`,
        [orderCode, representativeUserId],
      );
      const order = orderResult.rows[0];
      if (!order) {
        throw new AppError(404, "ASSIGNED_ORDER_NOT_FOUND", "This order is not assigned to your account");
      }

      if (action === "start") {
        // A second Start must never silently stop an active delivery. The courier
        // must explicitly pause or complete the previous order first.
        // The per-courier transaction lock above prevents parallel Start races.
        const previousCurrent = await client.query<{ id: string; order_code: string }>(
          `SELECT id::text, order_code
             FROM orders
            WHERE representative_user_id=$1
              AND status='Representative On The Way'
              AND id<>$2::uuid
              AND NOT is_deleted
              AND NOT is_archived
            FOR UPDATE`,
          [representativeUserId, order.id],
        );
        if (previousCurrent.rows.length) {
          throw new AppError(
            409,
            "OTHER_DELIVERY_ACTIVE",
            "An assigned delivery is already active. Pause or complete it before starting another.",
          );
        }
        // Repair an orphaned 'current' route stop only when no other delivery
        // is active. Never change another order's business status implicitly.
        await client.query(
          `UPDATE delivery_route_stops
              SET route_state='upcoming', updated_at=now()
            WHERE representative_user_id=$1
              AND route_state='current'
              AND order_id<>$2::uuid`,
          [representativeUserId, order.id],
        );
      }

      if (action === "start" && order.status === "Representative On The Way") {
        await client.query("COMMIT");
        return {
          orderId: orderCode,
          status: order.status,
          finalAmount: Number(order.final_minor) / 100,
        };
      }

      let nextStatus: string;
      if (action === "start") {
        if (!["Out With Representative", "Representative On The Way"].includes(order.status)) {
          throw new AppError(409, "ORDER_STATE_INVALID", "This delivery cannot be started from its current status");
        }
        nextStatus = "Representative On The Way";
      } else if (["cancel", "waiting", "problem"].includes(action)) {
        if (order.status !== "Representative On The Way") {
          throw new AppError(409, "ORDER_STATE_INVALID", "This delivery is not currently active");
        }
        nextStatus = "Out With Representative";
      } else {
        if (order.status !== "Representative On The Way") {
          throw new AppError(409, "ORDER_STATE_INVALID", "Start delivery before confirming it");
        }
        const locationResult = await client.query<{
          latitude: number;
          longitude: number;
          accuracy_meters: number | null;
          updated_at: Date;
        }>(
          `SELECT latitude, longitude, accuracy_meters, updated_at
             FROM representative_locations
            WHERE representative_user_id=$1
            FOR UPDATE`,
          [representativeUserId],
        );
        const location = locationResult.rows[0];
        if (!location || Date.now() - location.updated_at.getTime() > 2 * 60_000) {
          throw new AppError(409, "LOCATION_STALE", "Refresh your location before confirming delivery");
        }
        const destinationLat = Number(order.delivery_address?.latitude);
        const destinationLng = Number(order.delivery_address?.longitude);
        const hasVerifiedPin = Number.isFinite(destinationLat) && Number.isFinite(destinationLng) &&
          destinationLat !== 0 && destinationLng !== 0;
        const manualWithoutPin = order.delivery_address?.addressSource === "manual" &&
          !order.delivery_address?.latitude && !order.delivery_address?.longitude;
        if (!hasVerifiedPin && !manualWithoutPin) {
          throw new AppError(409, "DELIVERY_COORDINATES_MISSING", "Customer delivery coordinates are missing");
        }
        // Even manual-only destinations require an accurate, fresh GPS fix.
        // A manual address cannot prove arrival by distance; separate evidence
        // is still required for strong delivery assurance.
        if (location.accuracy_meters == null || !Number.isFinite(location.accuracy_meters) || location.accuracy_meters > 100) {
          throw new AppError(409, "LOCATION_INACCURATE", "Wait for GPS accuracy of 100 m or better before confirming delivery");
        }
        if (hasVerifiedPin) {
          const distance = distanceKm(location.latitude, location.longitude, destinationLat, destinationLng);
          if (distance > 0.5) {
            throw new AppError(409, "DELIVERY_TOO_FAR",
              `You must be within 500 m of the delivery address; current distance is ${distance.toFixed(2)} km`);
          }
        }
        nextStatus = "Delivered";
      }

      await client.query(
        `UPDATE orders SET
           status=$2,
           delivery_started_at=CASE
             WHEN $2='Representative On The Way'
               THEN COALESCE(delivery_started_at, now())
             ELSE NULL
           END,
           delivered_at=CASE WHEN $2='Delivered' THEN now() ELSE NULL END,
           payment_status=CASE
             WHEN $2='Delivered' AND lower(payment_method) LIKE '%cash%' AND legacy->>'collectionMode' IS DISTINCT FROM 'Third Party' THEN 'Paid'
             ELSE payment_status
           END,
           amount_paid_minor=CASE
             WHEN $2='Delivered' AND lower(payment_method) LIKE '%cash%' AND legacy->>'collectionMode' IS DISTINCT FROM 'Third Party' THEN final_minor
             WHEN $2<>'Delivered' AND lower(payment_method) LIKE '%cash%' AND legacy->>'collectionMode' IS DISTINCT FROM 'Third Party' THEN 0
             ELSE amount_paid_minor
           END,
           version=version+1,
           updated_at=now()
         WHERE id=$1`,
        [order.id, nextStatus],
      );
      const routeState =
        action === "start"
          ? "current"
          : action === "delivered"
            ? "delivered"
            : action === "waiting"
              ? "waiting"
              : action === "problem"
                ? "problem"
                : "upcoming";
      await client.query(
        `INSERT INTO delivery_route_stops (
           representative_user_id,order_id,sequence_number,route_state,note,
           started_at,completed_at,updated_at
         ) VALUES (
           $1,$2,
           COALESCE((SELECT MAX(sequence_number)+1 FROM delivery_route_stops WHERE representative_user_id=$1),1),
           $3,
           CASE WHEN $3='problem' THEN 'Representative reported a delivery problem' ELSE NULL END,
           CASE WHEN $3='current' THEN now() ELSE NULL END,
           CASE WHEN $3='delivered' THEN now() ELSE NULL END,
           now()
         )
         ON CONFLICT (representative_user_id,order_id) DO UPDATE SET
           route_state=EXCLUDED.route_state,
           note=EXCLUDED.note,
           started_at=CASE WHEN EXCLUDED.route_state='current'
             THEN COALESCE(delivery_route_stops.started_at,now())
             ELSE delivery_route_stops.started_at END,
           completed_at=CASE WHEN EXCLUDED.route_state='delivered'
             THEN now() ELSE delivery_route_stops.completed_at END,
           updated_at=now()`,
        [representativeUserId, order.id, routeState],
      );

      await this.applyOrderStatusTransition(
        client,
        order.id,
        orderCode,
        order.status,
        nextStatus,
        order.promotion,
        representativeUserId,
        "representative",
      );
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='orders'",
      );
      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, metadata
         ) VALUES ('representative',$1,$2,'orders',$3,$4::jsonb)`,
        [
          representativeUserId,
          `REPRESENTATIVE_ORDER_${action.toUpperCase()}`,
          orderCode,
          JSON.stringify({ from: order.status, to: nextStatus, routeState }),
        ],
      );
      await client.query("COMMIT");
      return {
        orderId: orderCode,
        status: nextStatus,
        finalAmount: Number(order.final_minor) / 100,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  public async recordAdminReturn(
    actorId: string,
    input: {
      itemCode: string;
      reason: string;
      condition: "Good" | "Damaged";
      refundAmount?: number | undefined;
      notes?: string | undefined;
    },
    requestId: string,
    returnRef?: string,
  ): Promise<Record<string, unknown>> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const returnsStateResult = await client.query<{ version: string }>(
        "SELECT version::text FROM dashboard_domain_state WHERE domain='returns' FOR UPDATE",
      );
      const returnsState = returnsStateResult.rows[0];
      const returnsRows = await readRelationalDashboardDomain(
        client,
        "returns",
      ) as Record<string, unknown>[];

      const existing = returnRef
        ? returnsRows.find(
            (row) =>
              (String(row.id || "") === returnRef ||
                String(row.returnId || "") === returnRef) &&
              !row.isDeleted,
          ) || null
        : null;

      if (returnRef && !existing) {
        throw new AppError(404, "RETURN_NOT_FOUND", "Return record not found");
      }

      const requestedItemCode = String(input.itemCode || "").trim();
      if (existing && String(existing.itemCode || "") !== requestedItemCode) {
        throw new AppError(
          409,
          "RETURN_ITEM_LOCKED",
          "The physical item cannot be changed after a return record is created",
        );
      }

      const lineResult = await client.query<{
        order_id: string;
        order_code: string;
        order_status: string;
        final_minor: string;
        amount_refunded_minor: string;
        promotion: Record<string, unknown> | null;
        customer_user_id: string | null;
        client_code: string | null;
        customer_name: string | null;
        email: string | null;
        contact_snapshot: Record<string, unknown>;
        order_item_id: string;
        inventory_item_id: string;
        item_code: string;
        model_id: string;
        model_name: string;
        color: string;
        size: string;
        final_unit_minor: string;
        discount_source: string;
      }>(
        `SELECT o.id::text AS order_id, o.order_code, o.status AS order_status,
                o.final_minor::text, o.amount_refunded_minor::text, o.promotion,
                o.customer_user_id::text, c.client_code, c.full_name AS customer_name,
                u.email, o.contact_snapshot,
                oi.id::text AS order_item_id, oi.inventory_item_id, oi.item_code, oi.model_id, oi.model_name,
                oi.color, oi.size, oi.final_unit_minor::text, oi.discount_source
           FROM orders o
           JOIN order_items oi ON oi.order_id=o.id
           LEFT JOIN customers c ON c.user_id=o.customer_user_id
           LEFT JOIN users u ON u.id=o.customer_user_id
          WHERE oi.item_code=$1
            AND o.status='Delivered'
            AND NOT o.is_deleted
          ORDER BY o.delivered_at DESC NULLS LAST, o.created_at DESC
          LIMIT 1
          FOR UPDATE OF o, oi`,
        [requestedItemCode],
      );
      const line = lineResult.rows[0];
      if (!line) {
        throw new AppError(
          422,
          "RETURN_NOT_ELIGIBLE",
          "Manual return intake requires an item from a delivered order",
        );
      }

      const inventoryResult = await client.query<{
        id: string;
        status: string;
        model_id: string;
        color: string;
        size: string;
      }>(
        `SELECT id, status, model_id, color, size
           FROM inventory_items
          WHERE id=$1
          FOR UPDATE`,
        [line.inventory_item_id],
      );
      const inventory = inventoryResult.rows[0];
      if (!inventory) {
        throw new AppError(409, "RETURN_ITEM_NOT_FOUND", "Physical item not found");
      }

      const duplicate = returnsRows.some((row) =>
        row !== existing &&
        String(row.itemCode || "") === requestedItemCode &&
        !row.isDeleted &&
        !["Rejected", "Closed"].includes(String(row.status || "")),
      );
      if (duplicate) {
        throw new AppError(
          409,
          "RETURN_ALREADY_EXISTS",
          "A return record already exists for this physical item",
        );
      }

      const previousRefundMinor = existing
        ? Math.max(0, Math.round((Number(existing.refundAmount) || 0) * 100))
        : 0;
      let requestedRefundMinor = Math.max(
        0,
        Math.round((Number(input.refundAmount) || 0) * 100),
      );
      const setLine = await client.query(
        "SELECT 1 FROM order_set_components WHERE order_item_id=$1",
        [line.order_item_id],
      );
      if (setLine.rowCount) requestedRefundMinor = Number(line.final_unit_minor || 0);
      const quantityAdjustment = await quantityReturnRefund(client, line.order_id, line.promotion, requestedItemCode,
        Number(line.final_minor), Number(line.amount_refunded_minor) - previousRefundMinor, String(existing?.id || ""));
      if (quantityAdjustment) requestedRefundMinor = existing ? previousRefundMinor : quantityAdjustment.refundMinor;
      const currentOrderRefundedMinor = Number(line.amount_refunded_minor || 0);
      const availableRefundMinor = Math.max(
        0,
        Number(line.final_minor || 0) - currentOrderRefundedMinor + previousRefundMinor,
      );
      const lineRefundLimitMinor = quantityAdjustment ? availableRefundMinor : Number(line.final_unit_minor || 0);

      if (
        requestedRefundMinor > availableRefundMinor ||
        requestedRefundMinor > lineRefundLimitMinor
      ) {
        throw new AppError(
          422,
          "REFUND_AMOUNT_INVALID",
          "Refund exceeds the remaining refundable amount for this order item",
        );
      }

      const contact = line.contact_snapshot || {};
      const now = new Date().toISOString();
      let record = existing;

      if (!record) {
        const sequence = await client.query<{ value: string }>(
          "SELECT nextval('dart_return_request_seq')::text AS value",
        );
        record = {
          id: randomUUID(),
          returnId: `R-${sequence.rows[0]!.value}`,
          orderId: line.order_code,
          clientId: line.client_code || "",
          clientName: line.customer_name || String(contact.name || ""),
          phone1: String(contact.phone1 || ""),
          phone2: String(contact.phone2 || "-"),
          email: line.email || String(contact.email || ""),
          itemCode: line.item_code,
          modelId: line.model_id,
          requestType: "Refund",
          isPostDeliveryReturn: true,
          originalNetAmount: Number(line.final_unit_minor) / 100,
          originalLineSnapshot: {
            itemId: line.inventory_item_id,
            itemCode: line.item_code,
            modelCode: line.model_id,
            name: line.model_name,
            color: line.color,
            size: line.size,
            qty: 1,
            finalUnitPrice: Number(line.final_unit_minor) / 100,
          },
          createdAt: now,
          date: now,
          isArchived: false,
          isDeleted: false,
          isChecked: false,
        };
        returnsRows.unshift(record);
      }

      const previousCondition = String(
        record.inspectionStatus || record.status || "",
      );
      Object.assign(record, {
        reason: String(input.reason || "Other"),
        notes: String(input.notes || ""),
        status: "Completed",
        inspectionStatus: input.condition,
        completedAt: String(record.completedAt || now),
        inspectedAt: now,
        updatedAt: now,
        refundAmount: requestedRefundMinor / 100,
        financialCompletionApplied: quantityAdjustment ? true : requestedRefundMinor > 0,
        ...(quantityAdjustment ? { quantityOfferAdjustment: existing?.quantityOfferAdjustment || quantityAdjustment } : {}),
      });

      if (input.condition === "Good") {
        await client.query(
          `UPDATE inventory_items
              SET status='In stock',
                  order_id=NULL,
                  purchase_date=NULL,
                  return_request_id=NULL,
                  cart_reservation_id=NULL,
                  reservation_until=NULL,
                  version=version+1,
                  updated_at=now()
            WHERE id=$1`,
          [inventory.id],
        );
      } else {
        await client.query(
          `UPDATE inventory_items
              SET status='Damaged',
                  return_request_id=$2,
                  cart_reservation_id=NULL,
                  reservation_until=NULL,
                  version=version+1,
                  updated_at=now()
            WHERE id=$1`,
          [inventory.id, String(record.id)],
        );
      }

      const damageStateResult = await client.query<{ version: string }>(
        "SELECT version::text FROM dashboard_domain_state WHERE domain='damage'",
      );
      const damageState = damageStateResult.rows[0];
      const damageRows = await readRelationalDashboardDomain(
        client,
        "damage",
      ) as Record<string, unknown>[];
      const existingDamageIndex = damageRows.findIndex(
        (row) =>
          String(row.itemCode || "") === requestedItemCode &&
          !row.isDeleted,
      );

      if (input.condition === "Damaged") {
        const damageRecord = {
          id:
            existingDamageIndex >= 0
              ? String(damageRows[existingDamageIndex]!.id || randomUUID())
              : randomUUID(),
          damageId:
            existingDamageIndex >= 0
              ? String(damageRows[existingDamageIndex]!.damageId || `DMG-${Date.now()}`)
              : `DMG-${Date.now()}`,
          itemCode: requestedItemCode,
          modelId: line.model_id,
          color: line.color,
          size: line.size,
          status: "Damaged",
          reason: String(input.reason || "Manual return inspection - Damaged"),
          notes: String(input.notes || ""),
          date: now,
          createdAt:
            existingDamageIndex >= 0
              ? String(damageRows[existingDamageIndex]!.createdAt || now)
              : now,
          inspectedAt: now,
          orderId: line.order_code,
          returnId: String(record.returnId || ""),
          clientId: line.client_code || "",
          clientName: line.customer_name || String(contact.name || ""),
          isArchived: false,
          isDeleted: false,
          isChecked: false,
        };
        if (existingDamageIndex >= 0) {
          damageRows[existingDamageIndex] = {
            ...damageRows[existingDamageIndex],
            ...damageRecord,
          };
        } else {
          damageRows.unshift(damageRecord);
        }
      } else if (existingDamageIndex >= 0) {
        damageRows.splice(existingDamageIndex, 1);
      }

      const nextRefundedMinor = Math.max(
        0,
        currentOrderRefundedMinor - previousRefundMinor + requestedRefundMinor,
      );
      await client.query(
        `UPDATE orders
            SET amount_refunded_minor=$2,
                payment_status=CASE
                  WHEN $2 >= final_minor AND $2 > 0 THEN 'Refunded'
                  WHEN $2 > 0 THEN 'Partially Refunded'
                  WHEN amount_paid_minor > 0 THEN 'Paid'
                  ELSE 'Unpaid'
                END,
                version=version+1,
                updated_at=now()
          WHERE id=$1`,
        [line.order_id, nextRefundedMinor],
      );

      if (
        orderBenefit(line.promotion, "Dart Card")?.cardId &&
        line.discount_source === "Dart Card" &&
        !record.dartCardUsageReversed
      ) {
        const cardStateResult = await client.query<{ version: string }>(
          "SELECT version::text FROM dashboard_domain_state WHERE domain='cards' FOR UPDATE",
        );
        const cardState = cardStateResult.rows[0];
        const cards = await readRelationalDashboardDomain(
          client,
          "cards",
        ) as Record<string, unknown>[];
        const card = cards.find(
          (row) =>
            String(row.cardId || row.id || "") ===
            String(orderBenefit(line.promotion, "Dart Card")?.cardId),
        );
        if (card) {
          card.purchasedItems = String(
            Math.max(0, Number(card.purchasedItems || 0) - 1),
          );
          card.requestedProducts = (
            Array.isArray(card.requestedProducts)
              ? card.requestedProducts
              : []
          ).filter((code) => String(code) !== requestedItemCode);
          const limit = Number(card.itemLimit || card.purchasedLimit || 10);
          const expiry = flexibleDateExpiry(card.expDate);
          if (
            Number(card.purchasedItems || 0) < limit &&
            (!expiry || expiry >= Date.now())
          ) {
            card.status = "Active";
          }
          record.dartCardUsageReversed = true;
          await client.query(
            `UPDATE dashboard_domain_state
                SET data=$1::jsonb, version=$2, updated_at=now()
              WHERE domain='cards'`,
            [
              JSON.stringify(cards),
              Number(cardState?.version || 1) + 1,
            ],
          );
        }
      }

      await this.restoreSetDartCardReturnedItem(
        client,line.order_id,line.order_item_id,requestedItemCode,String(record.id || ""),line.promotion,
      );

      const activityLog = Array.isArray(record.activityLog)
        ? record.activityLog as Record<string, unknown>[]
        : [];
      activityLog.push({
        id: randomUUID(),
        action: existing ? "MANUAL_RETURN_UPDATED" : "MANUAL_RETURN_RECORDED",
        previousCondition,
        condition: input.condition,
        refundAmount: requestedRefundMinor / 100,
        timestamp: now,
        actorRole: "Admin",
        actorId,
      });
      record.activityLog = activityLog;

      await client.query(
        `UPDATE dashboard_domain_state
            SET data=$1::jsonb, version=$2, updated_by=$3, updated_at=now()
          WHERE domain='returns'`,
        [
          JSON.stringify(returnsRows),
          Number(returnsState?.version || 1) + 1,
          actorId,
        ],
      );
      await client.query(
        `UPDATE dashboard_domain_state
            SET data=$1::jsonb, version=$2, updated_by=$3, updated_at=now()
          WHERE domain='damage'`,
        [
          JSON.stringify(damageRows),
          Number(damageState?.version || 1) + 1,
          actorId,
        ],
      );
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
      );
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='orders'",
      );
      await client.query("SELECT dart_restore_birthday_discount_after_return($1::uuid)", [line.order_id]);

      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id, metadata
         ) VALUES ('staff',$1,$2,'returns',$3,$4,$5::jsonb)`,
        [
          actorId,
          existing ? "MANUAL_RETURN_UPDATED" : "MANUAL_RETURN_RECORDED",
          String(record.id),
          requestId,
          JSON.stringify({
            returnId: record.returnId || "",
            orderCode: line.order_code,
            itemCode: requestedItemCode,
            condition: input.condition,
            refundAmount: requestedRefundMinor / 100,
          }),
        ],
      );

      await client.query("COMMIT");
      return record;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  public async adminManualReturn(
    actorId: string,
    input: {
      existingReturnId?: string | undefined;
      expectedUpdatedAt?: string | undefined;
      itemCode: string;
      reason: string;
      condition: "Good" | "Bad";
      refundAmount: number;
      clientName?: string | undefined;
      phone1?: string | undefined;
      phone2?: string | undefined;
      email?: string | undefined;
    },
    requestId: string,
  ): Promise<Record<string, unknown>> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      // Every return writer locks the shared return ledger before sale/item rows.
      const returnsStateResult = await client.query<{ version: string }>(
        "SELECT version::text FROM dashboard_domain_state WHERE domain='returns' FOR UPDATE",
      );

      const itemResult = await client.query<{
        item_id: string;
        order_item_id: string;
        item_code: string;
        model_id: string;
        color: string;
        size: string;
        item_status: string;
        current_order_code: string | null;
        cart_reservation_id: string | null;
        order_db_id: string;
        order_code: string;
        customer_user_id: string;
        final_minor: string;
        amount_refunded_minor: string;
        payment_status: string;
        promotion: Record<string, unknown> | null;
        contact_snapshot: Record<string, unknown>;
        client_code: string | null;
        line_final_minor: string;
        discount_source: string;
        physical_cost_minor: string;
      }>(
        `SELECT i.id AS item_id, oi.id::text AS order_item_id, i.item_code, i.model_id, i.color, i.size,
                i.status AS item_status, i.order_id AS current_order_code, i.cart_reservation_id,
                o.id::text AS order_db_id, o.order_code, o.customer_user_id::text,
                o.final_minor::text, o.amount_refunded_minor::text,
                o.payment_status, o.promotion, o.contact_snapshot,
                c.client_code, oi.final_unit_minor::text AS line_final_minor,
                oi.discount_source, i.cost_snapshot_minor::text AS physical_cost_minor
           FROM inventory_items i
           JOIN order_items oi ON oi.inventory_item_id=i.id
           JOIN orders o ON o.id=oi.order_id
           LEFT JOIN customers c ON c.user_id=o.customer_user_id
          WHERE lower(i.item_code)=lower($1)
            AND o.status='Delivered'
            AND NOT o.is_deleted
            AND ($2::text='' OR EXISTS (
              SELECT 1 FROM return_requests rr
               WHERE (rr.record_id=$2 OR rr.return_code=$2)
                 AND rr.order_id=o.id AND rr.inventory_item_id=i.id
            ))
          ORDER BY (i.order_id=o.order_code) DESC NULLS LAST, o.delivered_at DESC NULLS LAST, o.created_at DESC
          LIMIT 1
          FOR UPDATE OF i, o`,
        [input.itemCode.trim(), String(input.existingReturnId || "").trim()],
      );
      const item = itemResult.rows[0];
      if (!item) {
        throw new AppError(
          409,
          "MANUAL_RETURN_ITEM_INVALID",
          "Manual returns require an item from a delivered order",
        );
      }

      const returnsState = returnsStateResult.rows[0];
      const returnsRows = await readRelationalDashboardDomain(
        client,
        "returns",
      ) as Record<string, unknown>[];

      const existingId = String(input.existingReturnId || "").trim();
      const existing = existingId
        ? returnsRows.find(
            (row) =>
              String(row.id || "") === existingId ||
              String(row.returnId || "") === existingId,
          )
        : null;

      if (existingId && !existing) {
        throw new AppError(404, "RETURN_NOT_FOUND", "The return being edited no longer exists");
      }

      if (existing && input.expectedUpdatedAt !== undefined &&
          input.expectedUpdatedAt !== String(existing.updatedAt || existing.completedAt || existing.createdAt || "")) {
        throw new AppError(409, "RETURN_VERSION_CONFLICT", "The return changed after this form was opened. Reload it before saving.");
      }

      if (existing && !existing.manualAdmin) {
        throw new AppError(
          409,
          "MANUAL_RETURN_EDIT_INVALID",
          "Customer return requests must be managed through the return workflow",
        );
      }

      if (existing && !returnMatchesSale(existing, item.order_code, item.item_code, item.order_item_id)) {
        throw new AppError(409, "RETURN_IDENTITY_IMMUTABLE", "The original order and item of a return cannot be changed");
      }
      if (!existing && (item.item_status !== "Sold" || item.current_order_code !== item.order_code || item.cart_reservation_id)) {
        throw new AppError(409, "RETURN_ITEM_OWNERSHIP_CHANGED", "The item is no longer owned by this delivered sale");
      }

      const duplicate = returnsRows.find(
        (row) =>
          row !== existing &&
          returnMatchesSale(row, item.order_code, item.item_code, item.order_item_id) &&
          !row.isDeleted &&
          !["Rejected", "Closed"].includes(String(row.status || "")),
      );
      if (duplicate) {
        throw new AppError(409, "RETURN_ALREADY_EXISTS", "An active return already exists for this item");
      }

      const previousRefundMinor = existing
        ? Math.max(0, Math.round(Number(existing.refundAmount || 0) * 100))
        : 0;
      let requestedRefundMinor = Math.max(
        0,
        Math.round(Number(input.refundAmount || 0) * 100),
      );
      const setLine = await client.query(
        "SELECT 1 FROM order_set_components WHERE order_item_id=$1",
        [item.order_item_id],
      );
      if (setLine.rowCount) requestedRefundMinor = Number(item.line_final_minor || 0);
      const quantityAdjustment = await quantityReturnRefund(client, item.order_db_id, item.promotion, item.item_code,
        Number(item.final_minor), Number(item.amount_refunded_minor) - previousRefundMinor, String(existing?.id || ""));
      if (quantityAdjustment) requestedRefundMinor = existing ? previousRefundMinor : quantityAdjustment.refundMinor;
      if (existing && requestedRefundMinor !== previousRefundMinor && !input.expectedUpdatedAt) {
        throw new AppError(409, "RETURN_VERSION_REQUIRED", "Reload the return before changing its refund amount.");
      }
      const currentRefundedMinor = Number(item.amount_refunded_minor || 0);
      const baseWithoutThisReturn = Math.max(0, currentRefundedMinor - previousRefundMinor);
      const maxRemainingMinor = Math.max(0, Math.min(
        quantityAdjustment ? Number(item.final_minor) : Number(item.line_final_minor || 0), Number(item.final_minor || 0) - baseWithoutThisReturn,
      ));
      if (requestedRefundMinor > maxRemainingMinor) {
        throw new AppError(
          422,
          "REFUND_AMOUNT_TOO_HIGH",
          `Maximum remaining refundable amount is ${(maxRemainingMinor / 100).toFixed(2)} EGP`,
        );
      }

      if (
        existing &&
        String(existing.condition || existing.inspectionStatus || "") &&
        String(existing.condition || existing.inspectionStatus) !==
          (input.condition === "Bad" ? "Damaged" : "Good")
      ) {
        throw new AppError(
          409,
          "MANUAL_RETURN_CONDITION_IMMUTABLE",
          "Use the inspection workflow instead of changing a saved manual return condition",
        );
      }

      let returnId = String(existing?.returnId || "");
      if (!returnId) {
        const seq = await client.query<{ value: string }>(
          "SELECT nextval('dart_return_request_seq')::text AS value",
        );
        returnId = `R-${seq.rows[0]!.value}`;
      }
      const recordId = String(existing?.id || randomUUID());
      const priorUpdatedAt = new Date(String(existing?.updatedAt || "")).getTime();
      const now = new Date(Math.max(Date.now(), Number.isFinite(priorUpdatedAt) ? priorUpdatedAt + 1 : 0)).toISOString();
      const condition = input.condition === "Bad" ? "Damaged" : "Good";
      const contact = item.contact_snapshot || {};

      const previousValues = existing ? {
        condition: existing.condition || existing.inspectionStatus || "",
        refundAmount: Number(existing.refundAmount || 0),
      } : {};
      const refundAdjustments = Array.isArray(existing?.refundAdjustments)
        ? [...existing.refundAdjustments] : [];
      if (existing && requestedRefundMinor !== previousRefundMinor) {
        // Financial corrections are new dated postings. Never move or rewrite
        // the completed return's original posting in a closed period.
        refundAdjustments.push({ id: randomUUID(), amountMinor: requestedRefundMinor - previousRefundMinor,
          occurredAt: now, actorId, reason: input.reason });
      }
      const record: Record<string, unknown> = existing || {};
      Object.assign(record, {
        id: recordId,
        returnId,
        manualAdmin: true,
        requestType: "Refund",
        clientName: String(input.clientName || contact.name || ""),
        clientId: String(item.client_code || ""),
        itemCode: item.item_code,
        modelId: item.model_id,
        color: item.color,
        size: item.size,
        phone1: String(input.phone1 || contact.phone1 || ""),
        phone2: String(input.phone2 || contact.phone2 || "-"),
        email: String(input.email || contact.email || ""),
        reason: String(input.reason || "Other"),
        condition,
        inspectionStatus: condition,
        status: condition,
        orderId: item.order_code,
        orderItemId: item.order_item_id,
        isPostDeliveryReturn: true,
        refundAmount: requestedRefundMinor / 100,
        refundAdjustments,
        originalNetAmount: Number(item.line_final_minor || 0) / 100,
        originalLineSnapshot: existing?.originalLineSnapshot || {
          itemCode: item.item_code,
          costSnapshot: Number(item.physical_cost_minor) / 100,
        },
        financialCompletionApplied: quantityAdjustment ? true : requestedRefundMinor > 0,
        ...(quantityAdjustment ? { quantityOfferAdjustment: existing?.quantityOfferAdjustment || quantityAdjustment } : {}),
        inspectedAt: String(existing?.inspectedAt || existing?.completedAt || now),
        completedAt: String(existing?.completedAt || existing?.createdAt || now),
        updatedAt: now,
        isArchived: Boolean(existing?.isArchived),
        isDeleted: false,
        isChecked: false,
        createdAt: String(existing?.createdAt || now),
      });

      if (!existing) {
        returnsRows.unshift(record);
      }

      if (!existing && condition === "Good") {
        await client.query(
          `UPDATE inventory_items
              SET status='In stock',
                  order_id=NULL,
                  purchase_date=NULL,
                  return_request_id=NULL,
                  cart_reservation_id=NULL,
                  reservation_until=NULL,
                  active=true,
                  is_archived=false,
                  is_deleted=false,
                  version=version+1,
                  updated_at=now()
            WHERE id=$1`,
          [item.item_id],
        );
      } else if (!existing) {
        await client.query(
          `UPDATE inventory_items
              SET status='Damaged',
                  order_id=NULL,
                  purchase_date=NULL,
                  return_request_id=$2,
                  cart_reservation_id=NULL,
                  reservation_until=NULL,
                  version=version+1,
                  updated_at=now()
            WHERE id=$1`,
          [item.item_id, recordId],
        );

        const damageStateResult = await client.query<{ version: string }>(
          "SELECT version::text FROM dashboard_domain_state WHERE domain='damage' FOR UPDATE",
        );
        const damageState = damageStateResult.rows[0];
        const damageRows = await readRelationalDashboardDomain(
          client,
          "damage",
        ) as Record<string, unknown>[];
        const damage = damageRows.find(
          (row) =>
            String(row.returnId || "") === returnId ||
            String(row.itemCode || "").toLowerCase() === item.item_code.toLowerCase(),
        );
        const damageRecord = damage || {};
        Object.assign(damageRecord, {
          id: String(damage?.id || randomUUID()),
          damageId: String(damage?.damageId || `DMG-${Date.now()}`),
          itemCode: item.item_code,
          modelId: item.model_id,
          color: item.color,
          size: item.size,
          status: "Damaged",
          reason: String(input.reason || "Manual return - Damaged"),
          date: now,
          createdAt: String(damage?.createdAt || now),
          updatedAt: now,
          inspectedAt: now,
          orderId: item.order_code,
          clientId: String(item.client_code || ""),
          clientName: String(input.clientName || contact.name || ""),
          returnId,
          requestType: "Refund",
          isArchived: false,
          isDeleted: false,
          isChecked: false,
        });
        if (!damage) damageRows.unshift(damageRecord);

        const damageVersion = Number(damageState?.version || 1);
        const damageUpdate = await client.query(
          `UPDATE dashboard_domain_state
              SET data=$2::jsonb,
                  version=version+1,
                  updated_by=$3,
                  updated_at=now()
            WHERE domain=$1 AND version=$4`,
          ["damage", JSON.stringify(damageRows), actorId, damageVersion],
        );
        if (!damageUpdate.rowCount) {
          throw new AppError(
            409,
            "DAMAGE_VERSION_CONFLICT",
            "Damage records changed while the manual return was being saved",
          );
        }
      }

      const newRefundedMinor = baseWithoutThisReturn + requestedRefundMinor;
      await client.query(
        `UPDATE orders
            SET amount_refunded_minor=$2,
                payment_status=CASE
                  WHEN $2 >= final_minor AND $2 > 0 THEN 'Refunded'
                  WHEN $2 > 0 THEN 'Partially Refunded'
                  WHEN lower(payment_method) LIKE '%cash%' THEN 'Paid'
                  ELSE payment_status
                END,
                version=version+1,
                updated_at=now()
          WHERE id=$1`,
        [item.order_db_id, newRefundedMinor],
      );

      if (
        orderBenefit(item.promotion, "Dart Card")?.cardId &&
        item.discount_source === "Dart Card" &&
        !record.dartCardUsageReversed
      ) {
        const cardStateResult = await client.query<{ version: string }>(
          "SELECT version::text FROM dashboard_domain_state WHERE domain='cards' FOR UPDATE",
        );
        const cardState = cardStateResult.rows[0];
        const cards = await readRelationalDashboardDomain(
          client,
          "cards",
        ) as Record<string, unknown>[];
        const card = cards.find(
          (row) =>
            String(row.cardId || row.id || "") === String(orderBenefit(item.promotion, "Dart Card")?.cardId),
        );
        if (card) {
          card.purchasedItems = String(
            Math.max(0, Number(card.purchasedItems || 0) - 1),
          );
          card.requestedProducts = (
            Array.isArray(card.requestedProducts) ? card.requestedProducts : []
          ).filter((code) => String(code) !== item.item_code);
          const limit = Number(card.itemLimit || card.purchasedLimit || 10);
          const expiry = flexibleDateExpiry(card.expDate);
          if (
            Number(card.purchasedItems || 0) < limit &&
            (!expiry || expiry >= Date.now())
          ) {
            card.status = "Active";
          }
          record.dartCardUsageReversed = true;
          await client.query(
            `UPDATE dashboard_domain_state
                SET data=$2::jsonb,
                    version=version+1,
                    updated_at=now()
              WHERE domain=$1 AND version=$3`,
            ["cards", JSON.stringify(cards), Number(cardState?.version || 1)],
          );
        }
      }

      await this.restoreSetDartCardReturnedItem(
        client,item.order_db_id,item.order_item_id,item.item_code,recordId,item.promotion,
      );

      const returnsVersion = Number(returnsState?.version || 1);
      const returnsUpdate = await client.query(
        `UPDATE dashboard_domain_state
            SET data=$2::jsonb,
                version=version+1,
                updated_by=$3,
                updated_at=now()
          WHERE domain=$1 AND version=$4`,
        ["returns", JSON.stringify(returnsRows), actorId, returnsVersion],
      );
      if (!returnsUpdate.rowCount) {
        throw new AppError(
          409,
          "RETURN_VERSION_CONFLICT",
          "Return records changed while the manual return was being saved",
        );
      }

      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
      );
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='orders'",
      );
      await client.query("SELECT dart_restore_birthday_discount_after_return($1::uuid)", [item.order_db_id]);
      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id,
           old_values, new_values, metadata
         ) VALUES ('staff',$1,$2,'returns',$3,$4,$5::jsonb,$6::jsonb,$7::jsonb)`,
        [
          actorId,
          existing ? "MANUAL_RETURN_UPDATED" : "MANUAL_RETURN_CREATED",
          recordId,
          requestId,
          JSON.stringify(previousValues),
          JSON.stringify({
            condition,
            refundAmount: requestedRefundMinor / 100,
          }),
          JSON.stringify({
            returnId,
            orderId: item.order_code,
            itemCode: item.item_code,
          }),
        ],
      );

      await client.query("COMMIT");
      return record;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  public async adminReturnAction(
    actorId: string,
    returnRef: string,
    input: {
      action: "approve" | "reject" | "assign" | "inspect" | "back";
      replacementItemCode?: string | undefined;
      reason?: string | undefined;
      representativeId?: string | undefined;
      condition?: "Good" | "Damaged" | undefined;
    },
    requestId: string,
  ): Promise<Record<string, unknown>> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const returnsStateResult = await client.query<{ version: string }>(
        "SELECT version::text FROM dashboard_domain_state WHERE domain='returns' FOR UPDATE",
      );
      const returnsState = returnsStateResult.rows[0];
      const rows = await readRelationalDashboardDomain(
        client,
        "returns",
      ) as Record<string, unknown>[];
      const record = rows.find(
        (row) =>
          String(row.id || "") === returnRef ||
          String(row.returnId || "") === returnRef,
      );
      if (!record || record.isDeleted) {
        throw new AppError(404, "RETURN_NOT_FOUND", "Return request not found");
      }

      const previousStatus = String(record.status || "");
      const now = new Date().toISOString();
      let inventoryChanged = false;

      if (input.action === "approve") {
        if (previousStatus !== "Pending Request") {
          throw new AppError(409, "RETURN_STATE_INVALID", "Only pending return requests can be approved");
        }

        if (String(record.requestType || "") === "Exchange") {
          await assertExchangeableSale(client, String(record.orderId || ""), String(record.itemCode || ""));
          const replacementCode = String(input.replacementItemCode || "").trim();
          if (!replacementCode) {
            throw new AppError(422, "EXCHANGE_REPLACEMENT_REQUIRED", "Choose a replacement item");
          }
          const replacementResult = await client.query<{
            id: string;
            item_code: string;
            model_id: string;
            color: string;
            size: string;
            status: string;
          }>(
            `SELECT id, item_code, model_id, color, size, status
               FROM inventory_items
              WHERE item_code=$1
                AND active
                AND NOT is_archived
                AND NOT is_deleted
              FOR UPDATE`,
            [replacementCode],
          );
          const replacement = replacementResult.rows[0];
          if (!replacement || String(replacement.status).toLowerCase() !== "in stock") {
            throw new AppError(409, "EXCHANGE_STOCK_UNAVAILABLE", "Replacement item is no longer in stock");
          }
          if (
            String(replacement.model_id) !== String(record.modelId || "") ||
            String(replacement.color) !== String(record.requestedColor || "") ||
            String(replacement.size) !== String(record.requestedSize || "")
          ) {
            throw new AppError(
              409,
              "EXCHANGE_VARIANT_MISMATCH",
              "Replacement must match the requested model, color and size",
            );
          }
          await client.query(
            `UPDATE inventory_items
                SET status='Processing/Held',
                    order_id=$2,
                    return_request_id=$3,
                    cart_reservation_id=NULL,
                    reservation_until=NULL,
                    version=version+1,
                    updated_at=now()
              WHERE id=$1`,
            [
              replacement.id,
              String(record.orderId || ""),
              String(record.id || returnRef),
            ],
          );
          record.replacementItemCode = replacement.item_code;
          record.replacementItemId = replacement.id;
          record.replacementLineSnapshot = {
            ...(record.originalLineSnapshot as Record<string, unknown> || {}),
            itemId: replacement.id,
            itemCode: replacement.item_code,
            modelCode: replacement.model_id,
            color: replacement.color,
            size: replacement.size,
            exchangedFromItemCode: record.itemCode || "",
          };
          inventoryChanged = true;
        }

        record.status = "Approved - Awaiting Representative";
        record.acceptedAt = now;
        record.updatedAt = now;
        record.inspectionStatus = String(record.inspectionStatus || "Pending");
      }

      if (input.action === "reject") {
        if (previousStatus !== "Pending Request") {
          throw new AppError(409, "RETURN_STATE_INVALID", "Only pending return requests can be rejected");
        }
        const reason = String(input.reason || "").trim();
        if (reason.length < 3) {
          throw new AppError(422, "RETURN_REJECTION_REASON_REQUIRED", "A rejection reason is required");
        }
        record.status = "Rejected";
        record.rejectionReason = reason;
        record.rejectedAt = now;
        record.updatedAt = now;
      }

      if (input.action === "assign") {
        if (previousStatus !== "Approved - Awaiting Representative") {
          throw new AppError(409, "RETURN_STATE_INVALID", "Approve the return before assigning a representative");
        }
        const representativeRef = String(input.representativeId || "").trim();
        const representativeResult = await client.query<{
          user_id: string;
          representative_code: string;
          full_name: string;
          phone: string | null;
        }>(
          `SELECT r.user_id::text, r.representative_code, r.full_name,
                  (
                    SELECT p.phone_display
                      FROM account_phones p
                     WHERE p.user_id=r.user_id
                       AND p.account_type='representative'
                     ORDER BY p.is_primary DESC, p.created_at
                     LIMIT 1
                  ) AS phone
             FROM representatives r
             JOIN users u ON u.id=r.user_id
            WHERE (r.user_id::text=$1 OR r.representative_code=$1)
              AND r.approval_status='approved'
              AND u.status='active'
            LIMIT 1`,
          [representativeRef],
        );
        const representative = representativeResult.rows[0];
        if (!representative) {
          throw new AppError(409, "REPRESENTATIVE_UNAVAILABLE", "Choose an active representative");
        }
        record.status = "Representative Assigned";
        record.representativeId = representative.user_id;
        record.representativeBusinessId = representative.representative_code;
        record.representativeName = representative.full_name;
        record.representativePhone = representative.phone || "";
        record.pickupGroupId = String(record.pickupGroupId || `RPG-${Date.now()}`);
        record.assignedAt = now;
        record.updatedAt = now;
      }

      if (input.action === "back") {
        if (previousStatus === "Pickup On The Way") {
          record.status = "Representative Assigned";
          record.pickupStartedAt = null;
          record.courierLocation = null;
          record.updatedAt = now;
        } else if (previousStatus === "Representative Assigned") {
          record.status = "Approved - Awaiting Representative";
          record.representativeId = "";
          record.representativeBusinessId = "";
          record.representativeName = "";
          record.representativePhone = "";
          record.pickupGroupId = "";
          record.assignedAt = null;
          record.pickupStartedAt = null;
          record.courierLocation = null;
          record.updatedAt = now;
        } else if (previousStatus === "Approved - Awaiting Representative") {
          if (String(record.requestType || "") === "Exchange" && record.replacementItemCode) {
            await client.query(
              `UPDATE inventory_items
                  SET status='In stock',
                      order_id=NULL,
                      return_request_id=NULL,
                      cart_reservation_id=NULL,
                      reservation_until=NULL,
                      version=version+1,
                      updated_at=now()
                WHERE item_code=$1
                  AND status='Processing/Held' AND return_request_id=$2 AND order_id=$3`,
              [String(record.replacementItemCode), String(record.id || returnRef), String(record.orderId || "")],
            );
            record.replacementItemCode = "";
            record.replacementItemId = "";
            record.replacementLineSnapshot = null;
            inventoryChanged = true;
          }
          record.status = "Pending Request";
          record.acceptedAt = null;
          record.updatedAt = now;
        } else if (previousStatus === "Rejected") {
          record.status = "Pending Request";
          record.rejectionReason = "";
          record.rejectedAt = null;
          record.updatedAt = now;
        } else {
          throw new AppError(
            409,
            "RETURN_ROLLBACK_INVALID",
            "This return cannot be moved back from its current state",
          );
        }
      }

      if (input.action === "inspect") {
        const isLegacyRefusal =
          !record.isPostDeliveryReturn &&
          previousStatus === "Pending Inspection";
        const isCompletedPostDelivery =
          Boolean(record.isPostDeliveryReturn) &&
          (Boolean(record.completedAt) || previousStatus === "Completed") &&
          String(record.inspectionStatus || "Pending") === "Pending";
        if (!isLegacyRefusal && !isCompletedPostDelivery) {
          throw new AppError(409, "RETURN_INSPECTION_INVALID", "This return is not awaiting inspection");
        }
        const condition = input.condition;
        if (!condition) {
          throw new AppError(422, "RETURN_CONDITION_REQUIRED", "Choose Good or Damaged");
        }

        const itemCode = String(record.itemCode || "");
        const itemResult = await client.query<{ id: string; model_id: string; color: string; size: string; status: string; return_request_id: string | null; order_id: string | null }>(
          `SELECT id, model_id, color, size, status, return_request_id, order_id
             FROM inventory_items
            WHERE item_code=$1
            FOR UPDATE`,
          [itemCode],
        );
        const item = itemResult.rows[0];
        if (!item) {
          throw new AppError(409, "RETURN_ITEM_NOT_FOUND", "Returned physical item not found");
        }
        if (item.status !== "Return Inspection" || item.return_request_id !== String(record.id || returnRef)
          || (item.order_id && item.order_id !== String(record.orderId || ""))) {
          throw new AppError(409, "RETURN_ITEM_OWNERSHIP_CHANGED", "This item is no longer awaiting inspection for this return");
        }

        if (condition === "Good") {
          await client.query(
            `UPDATE inventory_items
                SET status='In stock',
                    order_id=NULL,
                    purchase_date=NULL,
                    return_request_id=NULL,
                    cart_reservation_id=NULL,
                    reservation_until=NULL,
                    version=version+1,
                    updated_at=now()
              WHERE id=$1`,
            [item.id],
          );
        } else {
          await client.query(
            `UPDATE inventory_items
                SET status='Damaged',
                    return_request_id=$2,
                    version=version+1,
                    updated_at=now()
              WHERE id=$1`,
            [item.id, String(record.id || returnRef)],
          );

          const damageStateResult = await client.query<{ version: string }>(
            "SELECT version::text FROM dashboard_domain_state WHERE domain='damage' FOR UPDATE",
          );
          const damageState = damageStateResult.rows[0];
          const damageRows = await readRelationalDashboardDomain(
            client,
            "damage",
          ) as Record<string, unknown>[];
          if (!damageRows.some((row) => String(row.itemCode || "") === itemCode && !row.isDeleted)) {
            damageRows.unshift({
              id: randomUUID(),
              damageId: `DMG-${Date.now()}`,
              itemCode,
              modelId: item.model_id,
              color: item.color,
              size: item.size,
              status: "Damaged",
              reason: String(record.reason || "Return inspection - Damaged"),
              date: now,
              createdAt: now,
              inspectedAt: now,
              orderId: String(record.orderId || ""),
              returnId: String(record.returnId || ""),
              requestType: String(record.requestType || "Refund"),
              clientId: String(record.clientId || ""),
              isArchived: false,
              isDeleted: false,
              isChecked: false,
            });
          }
          const damageVersion = Number(damageState?.version || 1);
          const damageUpdate = await client.query(
            `UPDATE dashboard_domain_state
                SET data=$2::jsonb,
                    version=version+1,
                    updated_by=$3,
                    updated_at=now()
              WHERE domain=$1
                AND version=$4`,
            [
              "damage",
              JSON.stringify(damageRows),
              actorId,
              damageVersion,
            ],
          );
          if (!damageUpdate.rowCount) {
            throw new AppError(
              409,
              "DAMAGE_VERSION_CONFLICT",
              "Damage records changed while return inspection was being saved; reload and retry",
            );
          }
        }

        record.inspectionStatus = condition;
        if (isLegacyRefusal) record.status = condition;
        record.inspectedAt = now;
        record.updatedAt = now;
        inventoryChanged = true;
      }

      const activityLog = Array.isArray(record.activityLog)
        ? record.activityLog as Record<string, unknown>[]
        : [];
      activityLog.push({
        id: randomUUID(),
        action: `RETURN_${input.action.toUpperCase()}`,
        previousStatus,
        newStatus: record.status,
        timestamp: now,
        actorRole: "Admin",
        actorId,
        ...(input.condition ? { condition: input.condition } : {}),
      });
      record.activityLog = activityLog;

      const returnsVersion = Number(returnsState?.version || 1);
      const returnsUpdate = await client.query(
        `UPDATE dashboard_domain_state
            SET data=$2::jsonb,
                version=version+1,
                updated_by=$3,
                updated_at=now()
          WHERE domain=$1
            AND version=$4`,
        [
          "returns",
          JSON.stringify(rows),
          actorId,
          returnsVersion,
        ],
      );
      if (!returnsUpdate.rowCount) {
        throw new AppError(
          409,
          "RETURN_VERSION_CONFLICT",
          "Return records changed while this action was being saved; reload and retry",
        );
      }

      if (inventoryChanged) {
        await client.query(
          "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
        );
      }

      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id, metadata
         ) VALUES ('staff',$1,$2,'returns',$3,$4,$5::jsonb)`,
        [
          actorId,
          `RETURN_${input.action.toUpperCase()}`,
          String(record.id || returnRef),
          requestId,
          JSON.stringify({
            returnId: record.returnId || "",
            previousStatus,
            newStatus: record.status,
            representativeId: record.representativeId || "",
            condition: input.condition || "",
          }),
        ],
      );

      await client.query("COMMIT");
      return record;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  public async representativeReturnAction(
    representativeUserId: string,
    returnRef: string,
    action: "start" | "cancel" | "complete",
  ): Promise<Record<string, unknown>> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const representative = await client.query<{ representative_code: string }>(
        "SELECT representative_code FROM representatives WHERE user_id=$1 AND approval_status='approved'",
        [representativeUserId],
      );
      const repCode = representative.rows[0]?.representative_code;
      if (!repCode) {
        throw new AppError(403, "REPRESENTATIVE_UNAVAILABLE", "Representative account is not active");
      }

      const stateResult = await client.query<{ version: string }>(
        "SELECT version::text FROM dashboard_domain_state WHERE domain='returns' FOR UPDATE",
      );
      const state = stateResult.rows[0];
      const rows = await readRelationalDashboardDomain(
        client,
        "returns",
      ) as Record<string, unknown>[];
      const record = rows.find((row) =>
        (String(row.id || "") === returnRef || String(row.returnId || "") === returnRef) &&
        [representativeUserId, repCode].includes(String(row.representativeId || "")) &&
        !row.isDeleted &&
        !row.isArchived,
      );
      if (!record) {
        throw new AppError(404, "ASSIGNED_RETURN_NOT_FOUND", "This return is not assigned to your account");
      }

      if (action === "start" && String(record.status || "") === "Pickup On The Way") {
        await client.query("COMMIT");
        return record;
      }

      const previousStatus = String(record.status || "");
      const now = new Date().toISOString();
      let completedOrderId = "";

      if (action === "start") {
        if (!["Representative Assigned", "Pickup On The Way"].includes(previousStatus)) {
          throw new AppError(409, "RETURN_STATE_INVALID", "This pickup cannot be started from its current status");
        }
        record.status = "Pickup On The Way";
        record.pickupStartedAt = String(record.pickupStartedAt || now);
        record.updatedAt = now;
      } else if (action === "cancel") {
        if (!["Representative Assigned", "Pickup On The Way"].includes(previousStatus)) {
          throw new AppError(409, "RETURN_STATE_INVALID", "This pickup cannot be cancelled from its current status");
        }
        record.status = "Approved - Awaiting Representative";
        record.pickupStartedAt = null;
        record.courierLocation = null;
        record.lastFailedPickupAt = now;
        record.failedPickupAttempts = Number(record.failedPickupAttempts || 0) + 1;
        record.representativeId = "";
        record.representativeBusinessId = "";
        record.representativeName = "";
        record.representativePhone = "";
        record.pickupGroupId = "";
        record.assignedAt = null;
        record.updatedAt = now;
      } else {
        if (previousStatus !== "Pickup On The Way" || !record.pickupStartedAt) {
          throw new AppError(409, "RETURN_STATE_INVALID", "Start pickup before confirming it");
        }

        const locationResult = await client.query<{
          latitude: number;
          longitude: number;
          accuracy_meters: number | null;
          updated_at: Date;
        }>(
          `SELECT latitude, longitude, accuracy_meters, updated_at
             FROM representative_locations
            WHERE representative_user_id=$1
            FOR UPDATE`,
          [representativeUserId],
        );
        const location = locationResult.rows[0];
        if (!location || Date.now() - location.updated_at.getTime() > 2 * 60_000) {
          throw new AppError(409, "LOCATION_STALE", "Refresh your location before confirming pickup");
        }
        if (location.accuracy_meters == null || !Number.isFinite(location.accuracy_meters) || location.accuracy_meters > 100) {
          throw new AppError(409, "LOCATION_INACCURATE", "Wait for GPS accuracy of 100 m or better before confirming pickup");
        }
        const destinationLat = Number(record.latitude);
        const destinationLng = Number(record.longitude);
        if (
          !Number.isFinite(destinationLat) ||
          !Number.isFinite(destinationLng) ||
          !destinationLat ||
          !destinationLng
        ) {
          throw new AppError(409, "PICKUP_COORDINATES_MISSING", "Customer pickup coordinates are missing");
        }
        const distance = distanceKm(
          location.latitude,
          location.longitude,
          destinationLat,
          destinationLng,
        );
        if (distance > 1) {
          throw new AppError(
            409,
            "PICKUP_TOO_FAR",
            `You must be within 1 km of the pickup address; current distance is ${distance.toFixed(2)} km`,
          );
        }

        const itemCode = String(record.itemCode || "");
        const originalItemResult = await client.query<{
          id: string;
          status: string;
          order_id: string | null;
          cart_reservation_id: string | null;
          model_id: string;
          color: string;
          size: string;
          cost_snapshot_minor: string;
        }>(
          `SELECT id, status, model_id, color, size, order_id, cart_reservation_id, cost_snapshot_minor::text
             FROM inventory_items
            WHERE item_code=$1
            FOR UPDATE`,
          [itemCode],
        );
        const originalItem = originalItemResult.rows[0];
        if (!originalItem) {
          throw new AppError(409, "RETURN_ITEM_NOT_FOUND", "The original physical item could not be found");
        }

        const orderCode = String(record.orderId || "");
        if (originalItem.status !== "Sold" || originalItem.order_id !== orderCode || originalItem.cart_reservation_id) {
          throw new AppError(409, "RETURN_ITEM_OWNERSHIP_CHANGED", "The original item no longer belongs to this delivered sale");
        }
        const orderResult = await client.query<{
          id: string;
          final_minor: string;
          amount_refunded_minor: string;
          promotion: Record<string, unknown> | null;
          payment_status: string;
        }>(
          `SELECT id::text, final_minor::text, amount_refunded_minor::text,
                  promotion, payment_status
             FROM orders
            WHERE order_code=$1
              AND status='Delivered'
              AND NOT is_deleted
            FOR UPDATE`,
          [orderCode],
        );
        const order = orderResult.rows[0];
        if (!order) {
          throw new AppError(409, "RETURN_ORDER_NOT_FOUND", "The original delivered order could not be found");
        }
        completedOrderId = order.id;
        const discountLineResult = await client.query<{
          id: string; discount_source: string; final_unit_minor: string;
        }>(
          "SELECT id::text,discount_source,final_unit_minor::text FROM order_items WHERE order_id=$1 AND item_code=$2 FOR UPDATE",
          [order.id, itemCode],
        );
        const returnedLine = discountLineResult.rows[0];
        if (!returnedLine) throw new AppError(409,"RETURN_ORDER_LINE_NOT_FOUND","Original order line could not be found");
        if (record.orderItemId && String(record.orderItemId) !== returnedLine.id) {
          throw new AppError(409, "RETURN_IDENTITY_IMMUTABLE", "The original order line of this return has changed");
        }
        record.orderItemId = returnedLine.id;
        record.originalLineSnapshot = {
          ...(record.originalLineSnapshot as Record<string, unknown> || {}),
          costSnapshot: Number(originalItem.cost_snapshot_minor) / 100,
        };
        const returnedDiscountSource = returnedLine.discount_source || "None";

        const requestType = String(record.requestType || "");
        if (requestType === "Exchange") {
          await assertExchangeableSale(client, orderCode, itemCode);
        }
        await client.query(
          `UPDATE inventory_items
              SET status='Return Inspection',
                  return_request_id=$2,
                  version=version+1,
                  updated_at=now()
            WHERE id=$1`,
          [originalItem.id, String(record.id || "")],
        );

        if (requestType === "Refund") {
          // Refund is always derived from the immutable order-item snapshot. For a Set
          // this is the exact allocated share captured at checkout, never a client/admin amount.
          const quantityAdjustment = await quantityReturnRefund(client, order.id, order.promotion, itemCode,
            Number(order.final_minor), Number(order.amount_refunded_minor), String(record.id || ""));
          const refundMinor = quantityAdjustment?.refundMinor ?? Math.max(0,Number(returnedLine.final_unit_minor || 0));
          if (quantityAdjustment) record.quantityOfferAdjustment = quantityAdjustment;
          record.originalNetAmount = Number(returnedLine.final_unit_minor || 0) / 100;
          const finalMinor = Number(order.final_minor || 0);
          const refundedMinor = Math.min(
            finalMinor,
            Number(order.amount_refunded_minor || 0) + refundMinor,
          );
          await client.query(
            `UPDATE orders
                SET amount_refunded_minor=$2,
                    payment_status=CASE
                      WHEN $2 >= final_minor THEN 'Refunded'
                      WHEN $2 > 0 THEN 'Partially Refunded'
                      ELSE payment_status
                    END,
                    version=version+1,
                    updated_at=now()
              WHERE id=$1`,
            [order.id, refundedMinor],
          );
          record.refundAmount = refundMinor / 100;
          record.financialCompletionApplied = true;

          if (
            orderBenefit(order.promotion, "Dart Card")?.cardId &&
            returnedDiscountSource === "Dart Card"
          ) {
            const cardStateResult = await client.query<{ version: string }>(
              "SELECT version::text FROM dashboard_domain_state WHERE domain='cards' FOR UPDATE",
            );
            const cardState = cardStateResult.rows[0];
            const cards = await readRelationalDashboardDomain(
              client,
              "cards",
            ) as Record<string, unknown>[];
            const card = cards.find(
              (row) => String(row.cardId || row.id || "") === String(orderBenefit(order.promotion, "Dart Card")?.cardId),
            );
            if (card && !record.dartCardUsageReversed) {
              card.purchasedItems = String(Math.max(0, Number(card.purchasedItems || 0) - 1));
              card.requestedProducts = (Array.isArray(card.requestedProducts)
                ? card.requestedProducts
                : []
              ).filter((code) => String(code) !== itemCode);
              const limit = Number(card.itemLimit || card.purchasedLimit || 10);
              const expiry = flexibleDateExpiry(card.expDate);
              if (
                Number(card.purchasedItems || 0) < limit &&
                (!expiry || expiry >= Date.now())
              ) {
                card.status = "Active";
              }
              record.dartCardUsageReversed = true;
              await client.query(
                `UPDATE dashboard_domain_state
                    SET data=$1::jsonb, version=$2, updated_at=now()
                  WHERE domain='cards'`,
                [
                  JSON.stringify(cards),
                  Number(cardState?.version || 1) + 1,
                ],
              );
            }
          }

          await this.restoreSetDartCardReturnedItem(
            client,order.id,returnedLine.id,itemCode,String(record.id || returnRef),order.promotion,
          );
        } else if (requestType === "Exchange") {
          const replacementCode = String(record.replacementItemCode || "");
          if (!replacementCode) {
            throw new AppError(409, "EXCHANGE_REPLACEMENT_MISSING", "A replacement item must be reserved before pickup completion");
          }
          const replacementResult = await client.query<{
            id: string;
            item_code: string;
            model_id: string;
            color: string;
            size: string;
            status: string;
            cost_snapshot_minor: string;
          }>(
            `SELECT id, item_code, model_id, color, size, status, cost_snapshot_minor::text
               FROM inventory_items
              WHERE item_code=$1
              FOR UPDATE`,
            [replacementCode],
          );
          const replacement = replacementResult.rows[0];
          if (!replacement || String(replacement.status).toLowerCase() !== "processing/held") {
            throw new AppError(409, "EXCHANGE_REPLACEMENT_UNAVAILABLE", "The held replacement item is no longer available");
          }
          if (
            replacement.model_id !== originalItem.model_id ||
            (record.requestedColor && replacement.color !== String(record.requestedColor)) ||
            (record.requestedSize && replacement.size !== String(record.requestedSize))
          ) {
            throw new AppError(
              409,
              "EXCHANGE_VARIANT_MISMATCH",
              "Replacement must use the original model and the color/size selected for this exchange",
            );
          }

          record.replacementLineSnapshot = {
            ...(record.replacementLineSnapshot as Record<string, unknown> || {}),
            itemCode: replacement.item_code,
            costSnapshot: Number(replacement.cost_snapshot_minor) / 100,
          };

          await client.query(
            `UPDATE inventory_items
                SET status='Sold',
                    order_id=$2,
                    purchase_date=$3,
                    cart_reservation_id=NULL,
                    reservation_until=NULL,
                    version=version+1,
                    updated_at=now()
              WHERE id=$1`,
            [replacement.id, orderCode, new Date().toISOString().slice(0, 10)],
          );
          const updatedLine = await client.query(
            `UPDATE order_items
                SET inventory_item_id=$3,
                    item_code=$4,
                    model_id=$5,
                    model_name=COALESCE((
                      SELECT name FROM catalog_models WHERE model_id=$5
                    ), model_name),
                    color=$6,
                    size=$7
              WHERE order_id=$1 AND item_code=$2`,
            [
              order.id,
              itemCode,
              replacement.id,
              replacement.item_code,
              replacement.model_id,
              replacement.color,
              replacement.size,
            ],
          );
          if (!updatedLine.rowCount) {
            throw new AppError(409, "EXCHANGE_ORDER_LINE_NOT_FOUND", "Original order line could not be updated");
          }
          record.exchangeCompletionApplied = true;
          await client.query("UPDATE orders SET version=version+1,updated_at=now() WHERE id=$1", [order.id]);
          record.exchangeHistoryEntry = {
            fromItemCode: itemCode,
            toItemCode: replacement.item_code,
            completedAt: now,
          };
        } else {
          throw new AppError(409, "RETURN_TYPE_INVALID", "Unsupported return request type");
        }

        record.status = "Completed";
        record.completedAt = now;
        record.updatedAt = now;
        record.inspectionStatus = String(record.inspectionStatus || "Pending");
        record.customerCourierFeeStatus =
          Number(record.customerCourierFee || 0) > 0
            ? "Collected by Representative"
            : "Not Applicable";
        record.brandCourierFeeStatus =
          Number(record.brandCourierFee || 0) > 0
            ? "Paid by Dart"
            : "Not Applicable";

        await client.query(
          "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
        );
        await client.query(
          "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='orders'",
        );
      }

      const activityLog = Array.isArray(record.activityLog)
        ? record.activityLog as Record<string, unknown>[]
        : [];
      activityLog.push({
        id: `EVT-${Date.now().toString(36)}`,
        action:
          action === "start"
            ? "RETURN_PICKUP_STARTED"
            : action === "cancel"
              ? "RETURN_PICKUP_FAILED"
              : "RETURN_PICKUP_COMPLETED",
        previousStatus,
        newStatus: record.status,
        timestamp: now,
        actorRole: "Representative",
        representativeId: representativeUserId,
      });
      record.activityLog = activityLog;

      const returnStateVersion = Number(state?.version || 1);
      const returnStateUpdate = await client.query(
        `UPDATE dashboard_domain_state
            SET data=$2::jsonb,
                version=version+1,
                updated_at=now()
          WHERE domain=$1
            AND version=$3`,
        [
          "returns",
          JSON.stringify(rows),
          returnStateVersion,
        ],
      );
      if (!returnStateUpdate.rowCount) {
        throw new AppError(
          409,
          "RETURN_VERSION_CONFLICT",
          "Return request changed while this pickup action was being saved; refresh and retry",
        );
      }

      if (action === "complete" && completedOrderId) {
        await client.query("SELECT dart_restore_birthday_discount_after_return($1::uuid)", [completedOrderId]);
      }

      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, metadata
         ) VALUES ('representative',$1,$2,'returns',$3,$4::jsonb)`,
        [
          representativeUserId,
          action === "start"
            ? "RETURN_PICKUP_STARTED"
            : action === "cancel"
              ? "RETURN_PICKUP_FAILED"
              : "RETURN_PICKUP_COMPLETED",
          String(record.id || returnRef),
          JSON.stringify({
            returnId: record.returnId || returnRef,
            from: previousStatus,
            to: record.status,
            requestType: record.requestType || "",
          }),
        ],
      );

      await client.query("COMMIT");
      return record;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  public async adminOrdersVersion(): Promise<number> {
    return readAdminOrdersVersion(this.pool);
  }

  public async adminOrders(scope?: AdminOrdersScope): Promise<AdminOrdersState> {
    return readAdminOrders(this.pool, scope);
  }

  private async ordersAfterCommit(
    version: number,
    responseOptions?: OrderResponseOptions,
    orderIds: string[] = [],
    customerIds: string[] = [],
  ): Promise<AdminOrdersState> {
    if (responseOptions?.suppressOrders) return { version, orders: [] };
    try {
      if (!responseOptions) return await this.adminOrders();
      const baseVersion = responseOptions.baseVersion;
      // A gap may contain another writer's changes, so never advance a partial snapshot across it.
      if (!baseVersion || !orderIds.length || (version !== baseVersion + 1 && version !== baseVersion))
        return { version, orders: [], refreshRequired: true };
      const state = await this.adminOrders({ orderIds, customerIds, expectedVersion: version });
      if (state.refreshRequired) return state;
      if (!orderIds.every((id) => state.orders.some((order) => order.id === id)))
        return { version, orders: [], refreshRequired: true };
      return { ...state, responseMode: "delta", baseVersion };
    } catch {
      console.warn("Order command committed; dashboard snapshot refresh deferred");
      return { version, orders: [], refreshRequired: true };
    }
  }

  public async adminOrderStateAction(
    actorId: string,
    orderRef: string,
    action: "archive" | "restore" | "delete",
    requestId: string,
    responseOptions?: OrderResponseOptions,
  ): Promise<AdminOrdersState> {
    const client = await this.pool.connect();
    let clientReleased = false;
    try {
      await client.query("BEGIN");
      const result = await client.query<{
        id: string;
        order_code: string;
        status: string;
        is_archived: boolean;
        is_deleted: boolean;
      }>(
        `SELECT id::text, order_code, status, is_archived, is_deleted
           FROM orders
          WHERE id::text=$1 OR order_code=$1
          LIMIT 1
          FOR UPDATE`,
        [orderRef],
      );
      const order = result.rows[0];
      if (!order) {
        throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
      }

      const finalStatuses = new Set(["Delivered", "Refused", "Cancelled", "Returned"]);
      if (action !== "restore" && !finalStatuses.has(order.status)) {
        throw new AppError(
          409,
          "ACTIVE_ORDER_PROTECTED",
          "Active orders cannot be archived or deleted; finish or cancel the workflow first",
        );
      }

      if (action === "archive") {
        await client.query(
          `UPDATE orders
              SET is_archived=true,
                  is_deleted=false,
                  version=version+1,
                  updated_at=now()
            WHERE id=$1`,
          [order.id],
        );
      } else if (action === "delete") {
        await client.query(
          `UPDATE orders
              SET is_archived=true,
                  is_deleted=true,
                  version=version+1,
                  updated_at=now()
            WHERE id=$1`,
          [order.id],
        );
      } else {
        await client.query(
          `UPDATE orders
              SET is_archived=false,
                  is_deleted=false,
                  version=version+1,
                  updated_at=now()
            WHERE id=$1`,
          [order.id],
        );
      }

      const versionUpdate = await client.query<{ version: string }>(
        `UPDATE domain_state_versions
            SET version=version+1, updated_at=now()
          WHERE domain='orders'
          RETURNING version::text`,
      );

      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id,
           old_values, new_values, metadata
         ) VALUES ('staff',$1,$2,'orders',$3,$4,$5::jsonb,$6::jsonb,$7::jsonb)`,
        [
          actorId,
          action === "archive"
            ? "ORDER_ARCHIVED"
            : action === "delete"
              ? "ORDER_SOFT_DELETED"
              : "ORDER_RESTORED",
          order.id,
          requestId,
          JSON.stringify({
            isArchived: order.is_archived,
            isDeleted: order.is_deleted,
          }),
          JSON.stringify({
            isArchived: action !== "restore",
            isDeleted: action === "delete",
          }),
          JSON.stringify({
            orderCode: order.order_code,
            status: order.status,
            preservedFinancialHistory: true,
          }),
        ],
      );

      await client.query("COMMIT");
      client.release();
      clientReleased = true;
      return await this.ordersAfterCommit(Number(versionUpdate.rows[0]?.version || 1), responseOptions, [order.id]);
    } catch (error) {
      if (!clientReleased) await client.query("ROLLBACK");
      throw error;
    } finally {
      if (!clientReleased) client.release();
    }
  }

  public async createAdminOrder(
    actorId: string,
    input: {
      clientId?: string | undefined;
      clientName: string;
      phone1: string;
      phone2?: string | undefined;
      email?: string | undefined;
      paymentMethod?: string | undefined;
      paymentStatus?: string | undefined;
      amountPaid?: number | undefined;
      amountRefunded?: number | undefined;
      orderSource?: string | undefined;
      deliveryNotes?: string | undefined;
      itemCodes: string[];
      collectionMode?: ThirdPartyInput["collectionMode"];
      payerName?: string | undefined;
      payerPhone?: string | undefined;
      discountPercent?: number | undefined;
      country?: string | undefined;
      governorate?: string | undefined;
      area?: string | undefined;
      street?: string | undefined;
      building?: string | undefined;
      floor?: string | undefined;
      latitude?: string | undefined;
      longitude?: string | undefined;
      fullAddress?: string | undefined;
    },
    requestId: string,
    responseOptions?: OrderResponseOptions,
  ): Promise<AdminOrdersState> {
    const client = await this.pool.connect();
    let clientReleased = false;
    try {
      await client.query("BEGIN");
      const payer = thirdPartyDetails(input);
      if (payer.collectionMode === "Third Party" && (Number(input.amountPaid) > 0 || Number(input.amountRefunded) > 0 || (input.paymentStatus && input.paymentStatus !== "Unpaid"))) {
        throw new AppError(422, "GIFT_PAYMENT_RECEIPT_REQUIRED", "Confirm gift payment from Income after saving the order");
      }
      await client.query("SELECT set_config('dart.finance_actor_id',$1,true),set_config('dart.finance_request_id',$2,true)", [actorId,requestId]);
      const itemCodes = [...new Set(
        input.itemCodes.map((code) => String(code || "").trim()).filter(Boolean),
      )];
      if (!itemCodes.length) {
        throw new AppError(422, "ORDER_ITEMS_REQUIRED", "A manual order must contain at least one physical item");
      }

      const manualSettingsResult = await client.query<{ data: Record<string, unknown> }>(
        "SELECT data FROM site_settings WHERE id='main' FOR SHARE",
      );
      const configuredManualCourierFee = Number(
        manualSettingsResult.rows[0]?.data?.courierFeePerOrder ??
          manualSettingsResult.rows[0]?.data?.deliveryCostPerPiece,
      );
      const manualCourierFeePerOrderMinor = Math.round(
        Math.max(
          0,
          Number.isFinite(configuredManualCourierFee)
            ? configuredManualCourierFee
            : 100,
        ) * 100,
      );
      const manualDeliveryCostMinor = manualCourierFeePerOrderMinor;
      const manualShippingMinor = shippingFeeMinor(manualSettingsResult.rows[0]?.data || {});

      const clientCode = String(input.clientId || "").trim();
      const referencedCustomer = clientCode && clientCode !== "-" ? await resolveCustomerReference(client, clientCode) : null;
      if (clientCode && clientCode !== "-" && !referencedCustomer) throw new AppError(404, "CUSTOMER_NOT_FOUND", "Select a valid customer");
      const customerUserId = referencedCustomer || await upsertCustomerRecord(client, {
        name: input.clientName, phone1: input.phone1, ...(input.email ? { email: input.email } : {}),
        ...(input.phone2 ? { phone2: input.phone2 } : {}),
      }, "admin");

      const contact = {
        name: String(input.clientName || "").trim(),
        phone1: String(input.phone1 || "").trim(),
        phone2: String(input.phone2 || "").trim(),
        email: String(input.email || "").trim(),
      };
      const address = {
        country: String(input.country || "Egypt"),
        governorate: String(input.governorate || ""),
        area: String(input.area || ""),
        street: String(input.street || ""),
        building: String(input.building || ""),
        floor: String(input.floor || ""),
        latitude: String(input.latitude || ""),
        longitude: String(input.longitude || ""),
        fullAddress: String(input.fullAddress || ""),
        addressSource: "Manual Admin",
      };

      const inserted = await client.query<{ id: string; order_code: string }>(
        `INSERT INTO orders (
           customer_user_id, status, payment_method, payment_status,
           subtotal_minor, order_discount_minor, final_minor, delivery_cost_minor, shipping_fee_minor,
           amount_paid_minor, amount_refunded_minor, contact_snapshot,
           delivery_address, delivery_notes, order_source, legacy
         ) VALUES (
           $1,'New',$2,$3,0,0,0,$4,$10,0,0,$5::jsonb,$6::jsonb,$7,$8,$9::jsonb
         )
         RETURNING id::text, order_code`,
        [
          customerUserId,
          String(input.paymentMethod || "Cash on Delivery"),
          String(input.paymentStatus || "Unpaid"),
          manualDeliveryCostMinor,
          JSON.stringify(contact),
          JSON.stringify(address),
          String(input.deliveryNotes || ""),
          String(input.orderSource || "Manual"),
          JSON.stringify({
            clientId: clientCode || "-",
            source: "Manual Admin",
            returnPolicySnapshot: snapshotReturnPeriods(manualSettingsResult.rows[0]?.data || {}),
            deliveryCost: manualDeliveryCostMinor / 100,
            courierFee: manualDeliveryCostMinor / 100,
            courierFeePerOrder: manualCourierFeePerOrderMinor / 100,
          }),
          manualShippingMinor,
        ],
      );
      const order = inserted.rows[0]!;

      await this.syncAdminOrderItems(
        client,
        order.id,
        order.order_code,
        { items: itemCodes },
        null,
        "New",
      );

      const discountPercent = Math.min(
        100,
        Math.max(0, Number(input.discountPercent) || 0),
      );
      const { subtotalMinor, finalMinor: itemsFinalMinor, manualBenefit } = await this.priceAdminOrderLines(client, order.id, discountPercent, customerUserId);
      const discountMinor = Math.max(0, subtotalMinor - itemsFinalMinor);
      const finalMinor = itemsFinalMinor + manualShippingMinor;
      if (payer.collectionMode === "Third Party" && finalMinor <= 0) throw new AppError(422,"GIFT_TOTAL_REQUIRED","A gift payer requires a positive order value");
      const amountPaidMinor = Math.min(
        finalMinor,
        Math.max(0, Math.round((Number(input.amountPaid) || 0) * 100)),
      );
      const amountRefundedMinor = Math.min(
        amountPaidMinor,
        Math.max(0, Math.round((Number(input.amountRefunded) || 0) * 100)),
      );

      await client.query(
        `UPDATE orders
            SET subtotal_minor=$2,
                order_discount_minor=$3,
                final_minor=$4,
                amount_paid_minor=$5,
                amount_refunded_minor=$6,
                promotion=$7::jsonb,
                legacy=legacy || $8::jsonb,
                version=version+1,
                updated_at=now()
          WHERE id=$1`,
        [
          order.id,
          subtotalMinor,
          discountMinor,
          finalMinor,
          amountPaidMinor,
          amountRefundedMinor,
          manualBenefit ? JSON.stringify(manualBenefit) : discountPercent
            ? JSON.stringify({
                type: "Manual Order Discount",
                percent: discountPercent,
              })
            : null,
          JSON.stringify({
            ...payer,
            discount: discountPercent,
            reasonDeduction: discountPercent ? "Order discount" : "-",
          }),
        ],
      );

      if (customerUserId) await consumeManualDiscount(client, manualBenefit || null, customerUserId, order.id, "staff", actorId, requestId);

      if (String(input.paymentMethod || "Cash on Delivery").toLowerCase().includes("cash")) {
        await this.refreshCodRiskForOrder(
          client,
          order.id,
          customerUserId,
          finalMinor,
          {
            preserveVerification: false,
            actorType: "staff",
            actorId,
            requestId,
            reason: "MANUAL_ORDER_CREATED",
          },
        );
      }

      await client.query(
        `INSERT INTO order_events (
           order_id, event_type, from_status, to_status, actor_type, actor_id, metadata
         ) VALUES ($1,'ORDER_CREATED',NULL,'New','staff',$2,$3::jsonb)`,
        [
          order.id,
          actorId,
          JSON.stringify({
            requestId,
            source: "Manual Admin",
            itemCount: itemCodes.length,
          }),
        ],
      );
      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id, metadata
         ) VALUES ('staff',$1,'MANUAL_ORDER_CREATED','orders',$2,$3,$4::jsonb)`,
        [
          actorId,
          order.id,
          requestId,
          JSON.stringify({
            orderCode: order.order_code,
            itemCount: itemCodes.length,
            discountPercent,
          }),
        ],
      );
      await queueOrderNotifications(client, order.id, "order.created");
      await queueOrderConfirmation(client, order.id);

      const versionUpdate = await client.query<{ version: string }>(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='orders' RETURNING version::text",
      );

      await client.query("COMMIT");
      client.release();
      clientReleased = true;
      return await this.ordersAfterCommit(Number(versionUpdate.rows[0]?.version || 1), responseOptions, [order.id]);
    } catch (error) {
      if (!clientReleased) await client.query("ROLLBACK");
      throw error;
    } finally {
      if (!clientReleased) client.release();
    }
  }

  public async updateAdminOrder(
    actorId: string,
    orderRef: string,
    input: {
      expectedVersion?: number | undefined;
      clientId?: string | undefined;
      clientName: string;
      phone1: string;
      phone2?: string | undefined;
      email?: string | undefined;
      paymentMethod?: string | undefined;
      paymentStatus?: string | undefined;
      amountPaid?: number | undefined;
      amountRefunded?: number | undefined;
      orderSource?: string | undefined;
      deliveryNotes?: string | undefined;
      itemCodes: string[];
      collectionMode?: ThirdPartyInput["collectionMode"];
      payerName?: string | undefined;
      payerPhone?: string | undefined;
      discountPercent?: number | undefined;
      country?: string | undefined;
      governorate?: string | undefined;
      area?: string | undefined;
      street?: string | undefined;
      building?: string | undefined;
      floor?: string | undefined;
      latitude?: string | undefined;
      longitude?: string | undefined;
      fullAddress?: string | undefined;
    },
    requestId: string,
    responseOptions?: OrderResponseOptions,
  ): Promise<AdminOrdersState> {
    const client = await this.pool.connect();
    let clientReleased = false;
    try {
      await client.query("BEGIN");
      const existingResult = await client.query<{
        id: string;
        order_code: string;
        status: string;
        subtotal_minor: string;
        order_discount_minor: string;
        final_minor: string;
        delivery_cost_minor: string;
        shipping_fee_minor: string;
        customer_user_id: string | null;
        promotion: Record<string, unknown> | null;
        has_set_groups: boolean;
        payment_method: string;
        payment_status: string;
        amount_paid_minor: string;
        amount_refunded_minor: string;
        contact_snapshot: Record<string, unknown> | null;
        delivery_address: Record<string, unknown> | null;
        delivery_notes: string;
        order_source: string;
        legacy: Record<string, unknown> | null;
        version: string;
      }>(
        `SELECT id::text, order_code, status, subtotal_minor::text,
                order_discount_minor::text, final_minor::text,
                delivery_cost_minor::text, shipping_fee_minor::text, customer_user_id::text, promotion,
                payment_method,payment_status,amount_paid_minor::text,amount_refunded_minor::text,
                contact_snapshot,delivery_address,delivery_notes,order_source,legacy,version::text,
                EXISTS(SELECT 1 FROM order_set_groups g WHERE g.order_id=orders.id) AS has_set_groups
           FROM orders
          WHERE (id::text=$1 OR order_code=$1)
            AND NOT is_deleted
          FOR UPDATE`,
        [orderRef],
      );
      const existing = existingResult.rows[0];
      if (!existing) {
        throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
      }
      if (input.expectedVersion !== undefined && input.expectedVersion !== Number(existing.version)) {
        throw new AppError(409, "ORDER_VERSION_CONFLICT", "The order changed after this form was opened; refresh it before saving");
      }

      if (existing.status === "Ready for Dispatch") {
        throw new AppError(409, "DISPATCH_PLAN_LOCKED", "Return to Preparing before editing order details; use Change Assignment for the courier");
      }

      const payer = thirdPartyDetails(input, existing.legacy || {});
      const gift = payer.collectionMode === "Third Party";
      if (gift) {
        if (existing.legacy?.collectionMode !== "Third Party" &&
          (["Delivered","Returned","Cancelled","Refused","Out With Representative","Representative On The Way"].includes(existing.status) || Number(existing.amount_paid_minor) > 0)) {
          throw new AppError(409, "ORDER_PAYER_LOCKED", "Only an unpaid order before dispatch can switch to a gift payer");
        }
        if ((input.amountPaid !== undefined && Math.round(input.amountPaid * 100) !== Number(existing.amount_paid_minor)) ||
            (input.amountRefunded !== undefined && Math.round(input.amountRefunded * 100) !== Number(existing.amount_refunded_minor)) ||
            (input.paymentStatus !== undefined && input.paymentStatus !== existing.payment_status)) {
          throw new AppError(409, "GIFT_PAYMENT_RECEIPT_REQUIRED", "Use Income to confirm gift payment and Returns to refund it");
        }
      }
      await client.query("SELECT set_config('dart.finance_actor_id',$1,true),set_config('dart.finance_request_id',$2,true)", [actorId,requestId]);
      const itemCodes = [...new Set(
        input.itemCodes.map((code) => String(code || "").trim()).filter(Boolean),
      )];
      if (!itemCodes.length) {
        throw new AppError(422, "ORDER_ITEMS_REQUIRED", "An order must contain at least one physical item");
      }

      const currentCodesResult = await client.query<{ item_code: string }>(
        "SELECT item_code FROM order_items WHERE order_id=$1 ORDER BY created_at, id",
        [existing.id],
      );
      const currentCodes = currentCodesResult.rows.map((row) => row.item_code);
      const itemSetChanged =
        currentCodes.length !== itemCodes.length ||
        currentCodes.some((code) => !itemCodes.includes(code));
      const hasReservedBenefit = ["Promotion", "Manual", "Birthday", "Dart Card"].some((type) => orderBenefit(existing.promotion, type));
      const financiallyLocked = (gift && Number(existing.amount_paid_minor) > 0) || ["Delivered", "Returned", "Cancelled", "Refused"].includes(existing.status) || hasReservedBenefit || existing.has_set_groups;
      // Match the admin editor's order-level rate. A Set/model line discount
      // is already in the immutable snapshot and is not a manual order discount.
      const existingDiscountPercent = Number(existing.promotion?.percent || existing.legacy?.discount || 0);
      const requestedDiscount = Math.min(100, Math.max(0, Number(input.discountPercent ?? existingDiscountPercent) || 0));

      const financialEdit = itemSetChanged || Math.abs(requestedDiscount - existingDiscountPercent) > 0.01;
      const preservePricing = financiallyLocked || !financialEdit;
      if (financiallyLocked && financialEdit) {
        throw new AppError(
          409,
          "ORDER_FINANCIAL_SNAPSHOT_LOCKED",
          "Completed, cancelled, refused or reward-reserved orders keep their original items and price snapshot",
        );
      }

      const clientCode = String(input.clientId || "").trim();
      const customerResult =
        clientCode && clientCode !== "-"
          ? await client.query<{ user_id: string }>(
              "SELECT user_id::text FROM customers WHERE client_code=$1 UNION SELECT customer_user_id::text FROM customer_identity_aliases WHERE alias=$1",
              [clientCode],
            )
          : { rows: [] as { user_id: string }[] };
      const customerUserId = customerResult.rows[0]?.user_id || null;

      if (financiallyLocked && clientCode && clientCode !== "-" && customerUserId !== existing.customer_user_id) {
        throw new AppError(409, "ORDER_BENEFIT_OWNER_IMMUTABLE", "An order with reserved discounts keeps its original customer");
      }

      if (!preservePricing) {
        await this.syncAdminOrderItems(
          client,
          existing.id,
          existing.order_code,
          { items: itemCodes },
          existing.status,
          existing.status,
        );
      }

      const priced = !preservePricing ? await this.priceAdminOrderLines(client, existing.id, requestedDiscount) : null;
      const subtotalMinor = preservePricing
        ? Number(existing.subtotal_minor)
        : priced!.subtotalMinor;
      const discountMinor = preservePricing
        ? Number(existing.order_discount_minor)
        : Math.max(0, subtotalMinor - priced!.finalMinor);
      const finalMinor = preservePricing
        ? Number(existing.final_minor)
        : priced!.finalMinor + Number(existing.shipping_fee_minor || 0);

      if (gift && finalMinor <= 0) throw new AppError(422,"GIFT_TOTAL_REQUIRED","A gift payer requires a positive order value");
      let updatedDeliveryCostMinor = Number(existing.delivery_cost_minor || 0);
      let updatedCourierFeePerOrderMinor = 0;
      if (!preservePricing) {
        const settingsResult = await client.query<{ data: Record<string, unknown> }>(
          "SELECT data FROM site_settings WHERE id='main'",
        );
        const configured = Number(
          settingsResult.rows[0]?.data?.courierFeePerOrder ??
            settingsResult.rows[0]?.data?.deliveryCostPerPiece,
        );
        updatedCourierFeePerOrderMinor = Math.round(
          Math.max(0, Number.isFinite(configured) ? configured : 100) * 100,
        );
        updatedDeliveryCostMinor = updatedCourierFeePerOrderMinor;
      }

      const amountPaidMinor = Math.min(
        finalMinor,
        Math.max(0, Math.round(input.amountPaid === undefined ? Number(existing.amount_paid_minor) : input.amountPaid * 100)),
      );
      const amountRefundedMinor = Math.min(
        amountPaidMinor,
        Math.max(0, Math.round(input.amountRefunded === undefined ? Number(existing.amount_refunded_minor) : input.amountRefunded * 100)),
      );
      if ((amountPaidMinor !== Number(existing.amount_paid_minor) ||
          amountRefundedMinor !== Number(existing.amount_refunded_minor) ||
          (input.paymentStatus !== undefined && input.paymentStatus !== existing.payment_status)) && input.expectedVersion === undefined) {
        throw new AppError(409, "ORDER_VERSION_REQUIRED", "Payment changes require the current order version");
      }
      const postedRefunds = await client.query<{ amount: string }>(
        `SELECT COALESCE(sum(CASE WHEN COALESCE(payload->>'refundAmount','0') ~ '^[0-9]+([.][0-9]+)?$'
          THEN round((payload->>'refundAmount')::numeric*100) ELSE 0 END),0)::text AS amount
          FROM return_requests WHERE order_code=$1
          AND lower(request_type) IN ('refund','return')
          AND COALESCE(payload->>'isPostDeliveryReturn','false')='true'
          AND (COALESCE(payload->>'completedAt','')<>'' OR lower(status) IN ('completed','good','damaged','bad'))`,
        [existing.order_code],
      );
      if (amountRefundedMinor < Number(postedRefunds.rows[0]?.amount || 0)) {
        throw new AppError(409, "ORDER_REFUND_LEDGER_CONFLICT", "The order cannot erase a completed refund; use the return workflow to correct its record");
      }
      if (amountRefundedMinor > 0 && input.paymentStatus !== undefined &&
          !["Refunded", "Partially Refunded"].includes(input.paymentStatus)) {
        throw new AppError(422, "ORDER_PAYMENT_STATE_INVALID", "A refunded order must retain its refund payment status");
      }

      const contact = {
        name: String(input.clientName || "").trim(),
        phone1: String(input.phone1 || "").trim(),
        phone2: String(input.phone2 ?? existing.contact_snapshot?.phone2 ?? "").trim(),
        email: String(input.email ?? existing.contact_snapshot?.email ?? "").trim(),
      };
      const address = {
        country: String(input.country ?? existing.delivery_address?.country ?? "Egypt"),
        governorate: String(input.governorate ?? existing.delivery_address?.governorate ?? ""),
        area: String(input.area ?? existing.delivery_address?.area ?? ""),
        street: String(input.street ?? existing.delivery_address?.street ?? ""),
        building: String(input.building ?? existing.delivery_address?.building ?? ""),
        floor: String(input.floor ?? existing.delivery_address?.floor ?? ""),
        latitude: String(input.latitude ?? existing.delivery_address?.latitude ?? ""),
        longitude: String(input.longitude ?? existing.delivery_address?.longitude ?? ""),
        fullAddress: String(input.fullAddress ?? existing.delivery_address?.fullAddress ?? ""),
        addressSource: existing.delivery_address?.addressSource || "Manual Admin",
      };

      await client.query(
        `UPDATE orders
            SET customer_user_id=COALESCE($2, customer_user_id),
                payment_method=$3,
                payment_status=$4,
                subtotal_minor=$5,
                order_discount_minor=$6,
                final_minor=$7,
                amount_paid_minor=$8,
                amount_refunded_minor=$9,
                promotion=$10::jsonb,
                contact_snapshot=$11::jsonb,
                delivery_address=$12::jsonb,
                delivery_notes=$13,
                order_source=$14,
                delivery_cost_minor=$15,
                legacy=legacy || $16::jsonb,
                version=version+1,
                updated_at=now()
          WHERE id=$1`,
        [
          existing.id,
          customerUserId,
          String(input.paymentMethod ?? existing.payment_method),
          String(input.paymentStatus ?? existing.payment_status),
          subtotalMinor,
          discountMinor,
          finalMinor,
          amountPaidMinor,
          amountRefundedMinor,
          preservePricing ? (existing.promotion ? JSON.stringify(existing.promotion) : null) : requestedDiscount
            ? JSON.stringify({
                type: "Manual Order Discount",
                percent: requestedDiscount,
              })
            : null,
          JSON.stringify(contact),
          JSON.stringify(address),
          String(input.deliveryNotes ?? existing.delivery_notes),
          String(input.orderSource ?? existing.order_source),
          updatedDeliveryCostMinor,
          JSON.stringify({
            clientId: clientCode || existing.legacy?.clientId || "-",
            ...payer,
            discount: requestedDiscount,
            reasonDeduction: requestedDiscount ? "Order discount" : "-",
            deliveryCost: updatedDeliveryCostMinor / 100,
            ...(updatedCourierFeePerOrderMinor
              ? {
                  courierFee: updatedCourierFeePerOrderMinor / 100,
                  courierFeePerOrder: updatedCourierFeePerOrderMinor / 100,
                }
              : {}),
          }),
        ],
      );

      const paymentMethod = String(input.paymentMethod ?? existing.payment_method);
      if (paymentMethod.toLowerCase().includes("cash") && (
        itemSetChanged || finalMinor !== Number(existing.final_minor) ||
        (customerUserId !== null && customerUserId !== existing.customer_user_id) ||
        paymentMethod !== existing.payment_method
      )) {
        await this.refreshCodRiskForOrder(
          client,
          existing.id,
          customerUserId || existing.customer_user_id,
          finalMinor,
          {
            preserveVerification: false,
            actorType: "staff",
            actorId,
            requestId,
            reason: "MANUAL_ORDER_UPDATED",
          },
        );
      }

      const versionUpdate = await client.query<{ version: string }>(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='orders' RETURNING version::text",
      );
      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id, metadata
         ) VALUES ('staff',$1,'MANUAL_ORDER_UPDATED','orders',$2,$3,$4::jsonb)`,
        [
          actorId,
          existing.id,
          requestId,
          JSON.stringify({
            orderCode: existing.order_code,
            financiallyLocked,
            preservePricing,
            itemSetChanged,
            discountPercent: requestedDiscount,
            before: { promotion: existing.promotion, amountPaidMinor: Number(existing.amount_paid_minor), amountRefundedMinor: Number(existing.amount_refunded_minor), paymentStatus: existing.payment_status },
            after: { promotion: preservePricing ? existing.promotion : requestedDiscount ? { type: "Manual Order Discount", percent: requestedDiscount } : null, amountPaidMinor, amountRefundedMinor, paymentStatus: input.paymentStatus ?? existing.payment_status },
          }),
        ],
      );
      await client.query("COMMIT");
      client.release();
      clientReleased = true;
      return await this.ordersAfterCommit(
        Number(versionUpdate.rows[0]?.version || 1), responseOptions, [existing.id],
        existing.customer_user_id ? [existing.customer_user_id] : [],
      );
    } catch (error) {
      if (!clientReleased) await client.query("ROLLBACK");
      throw error;
    } finally {
      if (!clientReleased) client.release();
    }
  }

  public async adminOrderWorkflowAction(
    actorId: string,
    orderRef: string,
    input: {
      expectedStatus: string;
      expectedVersion?: number | undefined;
      target:
        | "New"
        | "Accepted"
        | "Preparing"
        | "Ready for Dispatch"
        | "Out With Representative"
        | "Representative On The Way"
        | "Delivered"
        | "Refused"
        | "Cancelled";
      representativeId?: string | undefined;
      shippingCompanyId?: string | undefined;
      trackingNumber?: string | undefined;
      coverageConfirmed?: boolean | undefined;
      deliveryGroupId?: string | undefined;
      reason?: string | undefined;
      notes?: string | undefined;
    },
    requestId: string,
    includeState = true,
    responseOptions?: OrderResponseOptions,
  ): Promise<AdminOrdersState> {
    const client = await this.pool.connect();
    let clientReleased = false;
    const flow = [
      "New",
      "Accepted",
      "Preparing",
      "Ready for Dispatch",
      "Out With Representative",
      "Representative On The Way",
      "Delivered",
    ];
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('dart:admin-state-bulk-write'))",
      );
      const orderResult = await client.query<{
        id: string;
        order_code: string;
        status: string;
        promotion: Record<string, unknown> | null;
        is_archived: boolean;
        is_deleted: boolean;
        payment_method: string;
        representative_user_id: string | null;
        customer_user_id: string | null;
        final_minor: string;
        version: string;
        cod_verification_status: CodVerificationStatus;
        legacy: Record<string, unknown> | null;
      }>(
        `SELECT id::text, order_code, status, promotion, is_archived, is_deleted,
                payment_method, representative_user_id::text, customer_user_id::text,
                final_minor::text, version::text, cod_verification_status, legacy
           FROM orders
          WHERE id::text=$1::text OR order_code=$1::text
          LIMIT 1
          FOR UPDATE`,
        [orderRef],
      );
      const order = orderResult.rows[0];
      if (!order || order.is_deleted) {
        throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
      }
      if (order.is_archived) {
        throw new AppError(409, "ORDER_ARCHIVED", "Archived orders cannot change workflow state");
      }

      const previousStatus = String(order.status || "");
      const target = input.target;
      if (input.expectedVersion !== undefined && input.expectedVersion !== Number(order.version)) {
        throw new AppError(409, "ORDER_STATE_STALE", "Order assignment changed; refresh before confirming dispatch");
      }
      if (previousStatus === "Ready for Dispatch" && (target === "Out With Representative" || target === "Ready for Dispatch") && input.expectedVersion === undefined) {
        throw new AppError(422, "ORDER_VERSION_REQUIRED", "Confirm the current order version before changing its dispatch assignment");
      }
      if (previousStatus !== input.expectedStatus) {
        throw new AppError(
          409,
          "ORDER_STATE_STALE",
          `Order state changed from ${input.expectedStatus} to ${previousStatus}; refresh and retry`,
        );
      }
      const reassigning = previousStatus === "Ready for Dispatch" && target === previousStatus;
      if (previousStatus === target && !reassigning) {
        const version = await client.query<{ version: string }>(
          "SELECT version::text FROM domain_state_versions WHERE domain='orders'",
        );
        await client.query("COMMIT");
        transactionOpen = false;
        client.release();
        clientReleased = true;
        if (includeState) return await this.ordersAfterCommit(Number(version.rows[0]?.version || 1), responseOptions, [order.id]);
        return { version: Number(version.rows[0]?.version || 1), orders: [] };
      }

      const previousIndex = flow.indexOf(previousStatus);
      const targetIndex = flow.indexOf(target);
      const previousShipment=order.legacy?.deliveryShipment as DispatchedShipment|undefined;
      const external=previousShipment?.type==="external";
      const externalDelivered=external && previousStatus==="Out With Representative" && target==="Delivered";
      // Shipment has physically left the warehouse: never release inventory
      // merely by rolling the order back or marking it refused/cancelled.
      if(external && previousStatus==="Out With Representative" &&
        (["Preparing","Cancelled"].includes(target) ||
         (target==="Refused" && previousShipment?.status!=="Returned to Sender"))) {
        throw new AppError(409,"EXTERNAL_SHIPMENT_STILL_OUT",
          "Confirm physical parcel return before moving it to refused/inspection");
      }
      const isForward = previousIndex >= 0 && targetIndex === previousIndex + 1 &&
        !(external && target==="Representative On The Way");
      // Once handed over, moving back into preparation would erase a physical event.
      if (["Out With Representative", "Representative On The Way"].includes(previousStatus) &&
          ["Preparing", "Ready for Dispatch", "Cancelled"].includes(target)) {
        throw new AppError(409, "DISPATCH_ALREADY_CONFIRMED", "Record a delivery exception or parcel return after handover");
      }
      const isBack = previousIndex > 0 && targetIndex === previousIndex - 1;
      const isCancelled =
        target === "Cancelled" &&
        !["Delivered", "Refused", "Cancelled"].includes(previousStatus);
      const isRefused =
        target === "Refused" &&
        ["Out With Representative", "Representative On The Way"].includes(previousStatus);
      if (!isForward && !isBack && !isCancelled && !isRefused && !externalDelivered && !reassigning) {
        throw new AppError(
          409,
          "ORDER_STATE_INVALID",
          `Invalid order transition: ${previousStatus} -> ${target}`,
        );
      }

      if (isBack && previousStatus === "Delivered") {
        const effects = await client.query<{
          amount_refunded_minor: string; cod_settled_minor: string; has_returns: boolean;
        }>(
          `SELECT amount_refunded_minor::text, cod_settled_minor::text,
                  EXISTS(SELECT 1 FROM return_requests r WHERE r.order_id=orders.id
                    AND NOT r.is_deleted AND r.status NOT IN ('Rejected','Closed')) AS has_returns
             FROM orders WHERE id=$1`, [order.id],
        );
        const state = effects.rows[0];
        if (state?.has_returns || Number(state?.amount_refunded_minor || 0) > 0 || Number(state?.cod_settled_minor || 0) > 0) {
          throw new AppError(409, "DELIVERED_ORDER_LOCKED", "A delivered order with returns, refunds or COD settlements cannot be moved back");
        }
      }

      if (
        ((target === "Preparing" && !isBack) || (target === "Out With Representative" && previousStatus === "Ready for Dispatch")) &&
        String(order.payment_method || "").toLowerCase().includes("cash")
      ) {
        const risk = await this.refreshCodRiskForOrder(
          client,
          order.id,
          order.customer_user_id,
          Number(order.final_minor || 0),
          {
            preserveVerification: true,
            actorType: "staff",
            actorId,
            requestId,
            reason: target === "Preparing" ? "PREPARING_GATE_RECHECK" : "DISPATCH_GATE_RECHECK",
          },
        );
        if (!["Not Required", "Verified"].includes(risk.verificationStatus)) {
          if (risk.changed) {
            await client.query(
              "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='orders'",
            );
          }
          await client.query(
            `INSERT INTO audit_logs (
               actor_type, actor_id, action, entity_type, entity_id, request_id, metadata
             ) VALUES ('staff',$1,'ORDER_PREPARING_BLOCKED','orders',$2,$3,$4::jsonb)`,
            [
              actorId,
              order.id,
              requestId,
              JSON.stringify({
                orderCode: order.order_code,
                riskLevel: risk.riskLevel,
                riskScore: risk.riskScore,
                verificationStatus: risk.verificationStatus,
                riskReasons: risk.riskReasons,
                policyVersion: risk.policyVersion,
              }),
            ],
          );
          await client.query("COMMIT");
          transactionOpen = false;
          throw new AppError(
            409,
            "COD_VERIFICATION_REQUIRED",
            "COD verification must be completed before preparing or confirming dispatch",
            {
              riskLevel: risk.riskLevel,
              riskScore: risk.riskScore,
              verificationStatus: risk.verificationStatus,
              riskReasons: risk.riskReasons,
            },
          );
        }
      }

      let representativeUserId = order.representative_user_id;
      let dispatchedShipment: DispatchedShipment | null = null;
      let pendingDispatch = order.legacy?.pendingDispatch as DispatchAssignment | null | undefined;
      if (target === "Ready for Dispatch" && (previousStatus === "Preparing" || reassigning)) {
        const validated = await validateDispatchAssignment(client, order.id, input);
        pendingDispatch = validated.assignment;
        representativeUserId = null; // planned assignment is invisible to courier work/tracking
      }
      if (target === "Out With Representative" && previousStatus === "Ready for Dispatch") {
        if (!pendingDispatch) throw new AppError(409, "DISPATCH_ASSIGNMENT_REQUIRED", "Prepare a dispatch assignment first");
        if (input.representativeId || input.shippingCompanyId || input.trackingNumber || input.deliveryGroupId || input.coverageConfirmed !== undefined) {
          throw new AppError(422, "DISPATCH_ASSIGNMENT_CHANGED", "Save assignment changes before confirming dispatch");
        }
        const validated = await validateDispatchAssignment(client, order.id, {
          shippingCompanyId: pendingDispatch.companyId,
          representativeId: pendingDispatch.representativeId || undefined,
          trackingNumber: pendingDispatch.trackingNumber || undefined,
          coverageConfirmed: pendingDispatch.coverageConfirmed,
          deliveryGroupId: pendingDispatch.deliveryGroupId,
        });
        dispatchedShipment = validated.shipment;
        representativeUserId = validated.assignment.representativeId;
        pendingDispatch = validated.assignment;
      }
      if (previousStatus === "Ready for Dispatch" && ["Preparing", "Cancelled"].includes(target)) {
        representativeUserId = null;
        pendingDispatch = null;
      }

      const now = new Date().toISOString();
      const legacy = {
        ...(order.legacy && typeof order.legacy === "object" ? order.legacy : {}),
        ...(target === "Accepted" ? { acceptedAt: now } : {}),
        ...(target === "Preparing" ? { preparingAt: now } : {}),
        ...(target === "Ready for Dispatch" ? { readyForDispatchAt: now, pendingDispatch, deliveryShipment: null } : {}),
        ...(previousStatus === "Ready for Dispatch" && ["Preparing", "Cancelled"].includes(target)
          ? { readyForDispatchAt: null, pendingDispatch: null, deliveryGroupId: "" } : {}),
        ...(target === "Out With Representative" && previousStatus === "Ready for Dispatch"
          ? {
              outWithRepresentativeAt: now,
              dispatchConfirmedAt: now,
              pendingDispatch: null,
              deliveryGroupId: dispatchedShipment ? "" : String(pendingDispatch?.deliveryGroupId || ""),
              deliveryShipment: dispatchedShipment,
            }
          : {}),
        ...(target === "Representative On The Way"
          ? { representativeOnWayAt: now }
          : {}),
        ...(target === "Refused"
          ? {
              refusalReason: String(input.reason || "Other"),
              refusalNotes: String(input.notes || ""),
              refusedAt: now,
            }
          : {}),
        ...(target === "Cancelled"
          ? {
              cancellationReason: String(input.reason || "Cancelled"),
              cancellationNotes: String(input.notes || ""),
              cancelledAt: now,
            }
          : {}),
      } as Record<string, unknown>;

      if (isBack) {
        if (previousStatus === "Accepted") legacy.acceptedAt = null;
        if (previousStatus === "Preparing") legacy.preparingAt = null;
        if (previousStatus === "Out With Representative") {
          legacy.outWithRepresentativeAt = null;
          legacy.deliveryGroupId = "";
          legacy.deliveryShipment = null;
        }
        if (previousStatus === "Representative On The Way") {
          legacy.representativeOnWayAt = null;
        }
        if (previousStatus === "Delivered") {
          legacy.deliveredAt = null;
        }
      }

      await client.query(
        `UPDATE orders
            SET status=$2,
                representative_user_id=$3,
                delivery_started_at=CASE
                  WHEN $2='Representative On The Way'
                    THEN COALESCE(delivery_started_at, now())
                  ELSE NULL
                END,
                delivered_at=CASE
                  WHEN $2='Delivered' THEN now()
                  ELSE NULL
                END,
                payment_status=CASE
                  WHEN $2='Delivered' AND lower(payment_method) LIKE '%cash%' AND legacy->>'collectionMode' IS DISTINCT FROM 'Third Party' THEN 'Paid'
                  WHEN $1::text='Delivered' AND $2<>'Delivered' AND lower(payment_method) LIKE '%cash%' AND legacy->>'collectionMode' IS DISTINCT FROM 'Third Party' THEN 'Unpaid'
                  ELSE payment_status
                END,
                amount_paid_minor=CASE
                  WHEN $2='Delivered' AND lower(payment_method) LIKE '%cash%' AND legacy->>'collectionMode' IS DISTINCT FROM 'Third Party' THEN final_minor
                  WHEN $1::text='Delivered' AND $2<>'Delivered' AND lower(payment_method) LIKE '%cash%' AND legacy->>'collectionMode' IS DISTINCT FROM 'Third Party' THEN 0
                  ELSE amount_paid_minor
                END,
                legacy=$4::jsonb,
                version=version+1,
                updated_at=now()
          WHERE id=$5`,
        [
          previousStatus,
          target,
          representativeUserId,
          JSON.stringify(legacy),
          order.id,
        ],
      );

      await this.applyOrderStatusTransition(
        client,
        order.id,
        order.order_code,
        previousStatus,
        target,
        order.promotion,
        actorId,
      );

      if (previousStatus === "Ready for Dispatch" && target === "Out With Representative") {
        await queueOrderDispatch(client, order.id);
      }

      if (target === "Refused" && order.customer_user_id) {
        await this.refreshCodRiskForOrder(
          client,
          order.id,
          order.customer_user_id,
          Number(order.final_minor || 0),
          {
            preserveVerification: false,
            actorType: "staff",
            actorId,
            requestId,
            reason: "ORDER_REFUSED",
          },
        );
        await this.refreshActiveCustomerCodRisk(
          client,
          order.customer_user_id,
          order.id,
          actorId,
          requestId,
        );
      }

      const versionUpdate = await client.query<{ version: string }>(
        `UPDATE domain_state_versions
            SET version=version+1, updated_at=now()
          WHERE domain='orders'
          RETURNING version::text`,
      );
      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id,
           old_values, new_values, metadata
         ) VALUES ('staff',$1,'ORDER_WORKFLOW_CHANGED','orders',$2,$3,$4::jsonb,$5::jsonb,$6::jsonb)`,
        [
          actorId,
          order.id,
          requestId,
          JSON.stringify({ status: previousStatus, representativeId: order.representative_user_id,
            pendingDispatch: order.legacy?.pendingDispatch, dispatchConfirmedAt: order.legacy?.dispatchConfirmedAt }),
          JSON.stringify({
            status: target,
            representativeId: representativeUserId,
            pendingDispatch: legacy.pendingDispatch,
            dispatchConfirmedAt: legacy.dispatchConfirmedAt,
          }),
          JSON.stringify({
            orderCode: order.order_code,
            reason: String(input.reason || ""),
            notes: String(input.notes || ""),
            direction: isBack ? "back" : "forward",
          }),
        ],
      );

      await client.query("COMMIT");
      transactionOpen = false;
      client.release();
      clientReleased = true;
      if (!includeState) {
        return {
          version: Number(versionUpdate.rows[0]?.version || 1),
          orders: [],
        };
      }
      return await this.ordersAfterCommit(Number(versionUpdate.rows[0]?.version || 1), responseOptions, [order.id]);
    } catch (error) {
      if (transactionOpen) await client.query("ROLLBACK");
      throw error;
    } finally {
      if (!clientReleased) client.release();
    }
  }

  public async adminBulkOrderWorkflowAction(
    actorId: string,
    input: {
      orderRefs: string[];
      expectedVersions?: Record<string, number> | undefined;
      expectedStatus: string;
      target:
        | "New"
        | "Accepted"
        | "Preparing"
        | "Ready for Dispatch"
        | "Out With Representative"
        | "Representative On The Way"
        | "Delivered"
        | "Refused"
        | "Cancelled";
      representativeId?: string | undefined;
      reason?: string | undefined;
      notes?: string | undefined;
    },
    requestId: string,
    responseOptions?: OrderResponseOptions,
  ): Promise<{
    version: number;
    orders: Record<string, unknown>[];
    result: {
      requested: number;
      succeeded: Array<{ orderRef: string }>;
      failed: Array<{ orderRef: string; code: string; message: string }>;
    };
  }> {
    const succeeded: Array<{ orderRef: string }> = [];
    const failed: Array<{ orderRef: string; code: string; message: string }> = [];
    const deliveryGroupByOrderRef = new Map<string, string>();

    if (input.target === "Ready for Dispatch") {
      const orderRows = await this.pool.query<{
        id: string;
        order_code: string;
        customer_user_id: string | null;
      }>(
        `SELECT id::text, order_code, customer_user_id::text
           FROM orders
          WHERE id::text = ANY($1::text[]) OR order_code = ANY($1::text[])`,
        [input.orderRefs],
      );
      const deliveryGroupByCustomer = new Map<string, string>();
      for (const row of orderRows.rows) {
        if (!row.customer_user_id) continue;
        if (!deliveryGroupByCustomer.has(row.customer_user_id)) {
          deliveryGroupByCustomer.set(row.customer_user_id, `DLG-${randomUUID()}`);
        }
      }
      for (const row of orderRows.rows) {
        const groupId = row.customer_user_id
          ? deliveryGroupByCustomer.get(row.customer_user_id)
          : undefined;
        if (!groupId) continue;
        deliveryGroupByOrderRef.set(row.id, groupId);
        deliveryGroupByOrderRef.set(row.order_code, groupId);
      }
    }

    for (const orderRef of input.orderRefs) {
      try {
        await this.adminOrderWorkflowAction(
          actorId,
          orderRef,
          {
            expectedStatus: input.expectedStatus,
            expectedVersion: input.expectedVersions?.[orderRef],
            target: input.target,
            representativeId: input.representativeId,
            deliveryGroupId: deliveryGroupByOrderRef.get(orderRef),
            reason: input.reason,
            notes: input.notes,
          },
          requestId,
          false,
        );
        succeeded.push({ orderRef });
      } catch (error) {
        const known = error instanceof AppError;
        failed.push({
          orderRef,
          code: known ? error.code : "ORDER_WORKFLOW_FAILED",
          message: known ? error.message : "Order status update failed",
        });
      }
    }

    const state = await this.ordersAfterCommit(0, responseOptions);
    return {
      ...state,
      result: {
        requested: input.orderRefs.length,
        succeeded,
        failed,
      },
    };
  }


  // Only called by the signed Meta webhook, never by an unauthenticated customer route.
  public async orderWhatsAppReply(input: OrderWhatsAppReply): Promise<void> {
    const match = /^(confirm|cancel):([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.exec(input.payload);
    if (!match || !Number.isSafeInteger(input.timestamp) || input.timestamp > Date.now()/1000+300
      || input.timestamp < Date.now()/1000-86400) return;
    let phone: string;
    try { phone = normalizeEgyptianPhone(input.from); } catch { return; }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Lock the order first, matching the admin workflow's lock order.
      const result = await client.query<{
        id: string; order_code: string; status: string; version: string; final_minor: string;
        customer_user_id: string | null; promotion: Record<string, unknown> | null;
        legacy: Record<string, unknown> | null; cod_verification_status: string;
        confirmation_id: string; confirmation_state: string; expected_version: string;
        fresh: boolean; snapshot_minor: string; phone: string;
      }>(`SELECT o.id::text,o.order_code,o.status,o.version::text,o.final_minor::text,
          o.customer_user_id::text,o.promotion,o.legacy,o.cod_verification_status,
          c.id::text AS confirmation_id,c.state AS confirmation_state,c.expected_version::text,
          c.expires_at>now() AS fresh,c.final_minor::text AS snapshot_minor,
          o.contact_snapshot->>'phone1' AS phone
        FROM orders o JOIN order_whatsapp_confirmations c ON c.order_id=o.id
        WHERE c.id=$1 AND c.phone_normalized=$2 AND NOT o.is_deleted AND NOT o.is_archived
          AND ((o.customer_user_id IS NULL AND o.order_source<>'Website')
            OR EXISTS(SELECT 1 FROM users u WHERE u.id=o.customer_user_id AND u.status='active' AND u.deleted_at IS NULL))
        FOR UPDATE OF o,c`, [match[2], phone]);
      const order = result.rows[0];
      if (!order) { await client.query("COMMIT"); return; }
      // Editing the checkout phone also invalidates previously issued buttons.
      try { if (normalizeEgyptianPhone(order.phone || "") !== phone) { await client.query("COMMIT"); return; } }
      catch { await client.query("COMMIT"); return; }
      const action = match[1]!;
      const inserted = await client.query(`INSERT INTO order_whatsapp_replies(message_id,confirmation_id,action,outcome)
        VALUES($1,$2,$3,'received') ON CONFLICT(message_id) DO NOTHING RETURNING message_id`,
        [input.messageId, order.confirmation_id, action]);
      if (!inserted.rowCount) { await client.query("COMMIT"); return; }
      const current = Number(order.version) === Number(order.expected_version)
        && order.final_minor === order.snapshot_minor && order.fresh;
      const canConfirm = current && action === "confirm" && order.status === "New" && order.confirmation_state === "pending";
      const canCancel = current && action === "cancel" && ["New","Accepted"].includes(order.status)
        && ["pending","confirmed"].includes(order.confirmation_state);
      let outcome = "stale";
      if (canConfirm || canCancel) {
        const target = canConfirm ? "Accepted" : "Cancelled";
        const now = new Date().toISOString();
        const legacy = {...order.legacy, ...(canConfirm ? {acceptedAt:now,whatsappConfirmedAt:now} :
          {cancelledAt:now,cancellationReason:"Customer cancelled via WhatsApp"})};
        await client.query(`UPDATE orders SET status=$2,legacy=$3::jsonb,version=version+1,updated_at=now(),
          cod_verification_status=CASE WHEN $2='Accepted' THEN 'Verified' ELSE cod_verification_status END,
          cod_verification_reason=CASE WHEN $2='Accepted' THEN 'Customer confirmed via WhatsApp' ELSE cod_verification_reason END,
          cod_verified_at=CASE WHEN $2='Accepted' THEN now() ELSE cod_verified_at END,
          cod_verified_by=CASE WHEN $2='Accepted' THEN NULL ELSE cod_verified_by END
          WHERE id=$1`, [order.id,target,JSON.stringify(legacy)]);
        if (canConfirm) await client.query(`INSERT INTO cod_verification_events(order_id,customer_user_id,event_type,
          risk_level,risk_score,verification_status,policy_version,reason,actor_type,actor_id,metadata)
          SELECT id,customer_user_id,'VERIFICATION_APPROVED',cod_risk_level,cod_risk_score,'Verified',
            cod_risk_policy_version,'Customer confirmed via WhatsApp','customer',customer_user_id,
            jsonb_build_object('source','whatsapp') FROM orders WHERE id=$1`, [order.id]);
        await this.applyOrderStatusTransition(client,order.id,order.order_code,order.status,target,
          order.promotion,order.customer_user_id,"customer");
        await client.query(`UPDATE order_whatsapp_confirmations SET state=$2,decided_at=now(),
          expected_version=(SELECT version FROM orders WHERE id=$3) WHERE id=$1`,
          [order.confirmation_id,canConfirm ? "confirmed" : "cancelled",order.id]);
        await client.query("UPDATE domain_state_versions SET version=version+1,updated_at=now() WHERE domain='orders'");
        await client.query(`INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,request_id,old_values,new_values)
          VALUES('customer',$1,'ORDER_WHATSAPP_DECISION','orders',$2,$3,$4::jsonb,$5::jsonb)`,
          [order.customer_user_id,order.id,input.messageId,JSON.stringify({status:order.status,verification:order.cod_verification_status}),
            JSON.stringify({status:target,source:"whatsapp"})]);
        outcome = canConfirm ? "confirmed" : "cancelled";
      } else if (action === "confirm" && order.fresh
        && order.final_minor === order.snapshot_minor
        && ["Accepted","Preparing","Ready for Dispatch","Out With Representative","Representative On The Way","Delivered"].includes(order.status)
        && ["pending","confirmed"].includes(order.confirmation_state)) {
        // Dashboard acceptance can advance status/version before the buyer taps.
        // Acknowledge the real accepted state without re-accepting or changing stock.
        // Repeated taps after a WhatsApp acceptance reuse the original ACK key.
        // Only dashboard-first acceptance receives the distinct "already" reply.
        outcome = order.confirmation_state === "confirmed" ? "confirmed" : "already_accepted";
      } else if (action === "cancel" && order.confirmation_state === "cancelled" && order.status === "Cancelled") {
        outcome = "cancelled";
      }
      await client.query("UPDATE order_whatsapp_replies SET outcome=$2 WHERE message_id=$1", [input.messageId,outcome]);
      // One acknowledgment per decision/outcome, even when Meta gives repeated taps different message IDs.
      const body = outcome === "confirmed" ? `تم تأكيد طلبك ${order.order_code} بنجاح ✅ هنبدأ تجهيزه.` :
        outcome === "already_accepted" ? `طلبك ${order.order_code} متأكد بالفعل ✅ وإحنا شغالين عليه.` :
        outcome === "cancelled" ? `تم إلغاء طلبك ${order.order_code}.` :
        `تعذّر تنفيذ الاختيار للطلب ${order.order_code} لأن حالته أو تفاصيله اتغيّرت أو انتهت صلاحية التأكيد. راجع حسابك أو تواصل مع Dart.`;
      await client.query(`INSERT INTO outbox_events(aggregate_type,aggregate_id,event_type,payload,deduplication_key)
        VALUES('order',$1,'ORDER_WHATSAPP_ACK',$2::jsonb,$3)
        ON CONFLICT(deduplication_key) WHERE deduplication_key IS NOT NULL DO NOTHING`,
        [order.id,JSON.stringify({channel:"whatsapp",category:"service",to:phone,body,outcome,
          expiresAt:new Date((input.timestamp+86400)*1000).toISOString()}),
          `order-whatsapp-ack:${order.confirmation_id}:${action}:${outcome}`]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  public async adminCodVerificationAction(
    actorId: string,
    orderRef: string,
    input: {
      expectedVersion: number;
      decision: "verify" | "fail";
      reason: string;
    },
    requestId: string,
    responseOptions?: OrderResponseOptions,
  ): Promise<AdminOrdersState> {
    const client = await this.pool.connect();
    let clientReleased = false;
    try {
      await client.query("BEGIN");
      const result = await client.query<{
        id: string;
        order_code: string;
        status: string;
        customer_user_id: string | null;
        final_minor: string;
        version: string;
        is_deleted: boolean;
        cod_verification_status: CodVerificationStatus;
        payment_method: string;
      }>(
        `SELECT id::text, order_code, status, customer_user_id::text,
                final_minor::text, version::text, is_deleted, cod_verification_status,
                payment_method
           FROM orders
          WHERE id::text=$1 OR order_code=$1
          LIMIT 1
          FOR UPDATE`,
        [orderRef],
      );
      const order = result.rows[0];
      if (!order || order.is_deleted) {
        throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
      }
      if (Number(order.version) !== input.expectedVersion) {
        throw new AppError(
          409,
          "ORDER_VERSION_CONFLICT",
          "Order changed on another device; reload and retry",
        );
      }
      if (!String(order.payment_method || "").toLowerCase().includes("cash")) {
        throw new AppError(
          409,
          "COD_VERIFICATION_NOT_APPLICABLE",
          "COD verification only applies to Cash on Delivery orders",
        );
      }
      if (!["New", "Accepted"].includes(order.status)) {
        throw new AppError(
          409,
          "COD_VERIFICATION_STATE_INVALID",
          "COD verification can only be changed before Preparing",
        );
      }

      const risk = await this.refreshCodRiskForOrder(
        client,
        order.id,
        order.customer_user_id,
        Number(order.final_minor || 0),
        {
          preserveVerification: true,
          actorType: "staff",
          actorId,
          requestId,
          reason: "MANUAL_VERIFICATION_REVIEW",
        },
      );
      const currentAfterRisk = await client.query<{
        cod_verification_status: CodVerificationStatus;
      }>(
        "SELECT cod_verification_status FROM orders WHERE id=$1 FOR UPDATE",
        [order.id],
      );
      const previousVerificationStatus =
        currentAfterRisk.rows[0]?.cod_verification_status || risk.verificationStatus;
      const nextVerificationStatus: CodVerificationStatus =
        input.decision === "verify" ? "Verified" : "Failed";

      await client.query(
        `UPDATE orders
            SET cod_verification_status=$2,
                cod_verification_required=$5,
                cod_verification_reason=$3,
                cod_verified_at=CASE WHEN $2='Verified' THEN now() ELSE NULL END,
                cod_verified_by=CASE WHEN $2='Verified' THEN $4::uuid ELSE NULL END,
                version=version+1,
                updated_at=now()
          WHERE id=$1`,
        [
          order.id,
          nextVerificationStatus,
          input.reason,
          actorId,
          risk.verificationRequired,
        ],
      );
      await client.query(
        `INSERT INTO cod_verification_events (
           order_id, customer_user_id, event_type, risk_level, risk_score,
           verification_status, policy_version, reason, actor_type, actor_id, metadata
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'staff',$9,$10::jsonb)`,
        [
          order.id,
          order.customer_user_id,
          input.decision === "verify" ? "VERIFICATION_APPROVED" : "VERIFICATION_FAILED",
          risk.riskLevel,
          risk.riskScore,
          nextVerificationStatus,
          risk.policyVersion,
          input.reason,
          actorId,
          JSON.stringify({ orderCode: order.order_code }),
        ],
      );
      await client.query(
        `INSERT INTO order_events (
           order_id, event_type, from_status, to_status, actor_type, actor_id, metadata
         ) VALUES ($1,'COD_VERIFICATION_UPDATED',$2,$3,'staff',$4,$5::jsonb)`,
        [
          order.id,
          previousVerificationStatus,
          nextVerificationStatus,
          actorId,
          JSON.stringify({
            reason: input.reason,
            riskLevel: risk.riskLevel,
            riskScore: risk.riskScore,
          }),
        ],
      );
      const versionUpdate = await client.query<{ version: string }>(
        `UPDATE domain_state_versions
            SET version=version+1, updated_at=now()
          WHERE domain='orders'
          RETURNING version::text`,
      );
      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id,
           old_values, new_values, metadata
         ) VALUES ('staff',$1,'COD_VERIFICATION_UPDATED','orders',$2,$3,$4::jsonb,$5::jsonb,$6::jsonb)`,
        [
          actorId,
          order.id,
          requestId,
          JSON.stringify({ verificationStatus: previousVerificationStatus }),
          JSON.stringify({ verificationStatus: nextVerificationStatus }),
          JSON.stringify({
            orderCode: order.order_code,
            reason: input.reason,
            riskLevel: risk.riskLevel,
            riskScore: risk.riskScore,
            policyVersion: risk.policyVersion,
          }),
        ],
      );
      await client.query("COMMIT");
      client.release();
      clientReleased = true;
      return await this.ordersAfterCommit(Number(versionUpdate.rows[0]?.version || 1), responseOptions, [order.id]);
    } catch (error) {
      if (!clientReleased) await client.query("ROLLBACK");
      throw error;
    } finally {
      if (!clientReleased) client.release();
    }
  }

  private async priceAdminOrderLines(client: PoolClient, orderId: string, manualPercent: number, customerId?: string | null): Promise<{ subtotalMinor: number; finalMinor: number; manualBenefit?: Record<string, unknown> }> {
    await client.query(
      `WITH priced AS (
         SELECT id,original_unit_minor,
                CASE WHEN model_discount_percent>0 THEN model_discount_percent ELSE $2::numeric END AS percent
           FROM order_items WHERE order_id=$1
       ), amounts AS (
         SELECT *,GREATEST(0,round(original_unit_minor*(100-percent)/100))::bigint AS final_minor FROM priced
       ) UPDATE order_items oi SET final_unit_minor=a.final_minor,
           discount_percent=a.percent,discount_minor=a.original_unit_minor-a.final_minor,
           discount_source=CASE WHEN oi.model_discount_percent>0 THEN 'Model' WHEN a.percent>0 THEN 'Campaign' ELSE 'None' END,
           discount_reference=CASE WHEN oi.model_discount_percent>0 THEN oi.model_id WHEN a.percent>0 THEN 'MANUAL' ELSE NULL END
         FROM amounts a WHERE oi.id=a.id`, [orderId, manualPercent],
    );
    let manualBenefit: Record<string, unknown> | undefined;
    if (customerId && manualPercent <= 0) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dart:customer-rewards:${customerId}`]);
      const grant = await activeManualDiscount(client, customerId);
      const lines = (await client.query<{ id: string; base: string }>(`SELECT id::text,original_unit_minor::text AS base FROM order_items
        WHERE order_id=$1 AND discount_source='None' ORDER BY created_at,id`, [orderId])).rows;
      const allocations = allocateManualDiscount(grant, lines.map(line => ({ id: line.id, baseMinor: Number(line.base) })));
      if (grant && allocations.size) {
        for (const [id, minor] of allocations) await client.query(`UPDATE order_items SET final_unit_minor=original_unit_minor-$2,
          discount_minor=$2,discount_percent=CASE WHEN original_unit_minor>0 THEN $2::numeric*100/original_unit_minor ELSE 0 END,
          discount_source='Manual',discount_reference=$3 WHERE id=$1`, [id, minor, grant.id]);
        manualBenefit = { type: "Manual", id: grant.id, name: grant.name, kind: grant.kind, value: grant.value,
          percent: grant.kind === "percent" ? grant.value / 100 : 0,
          discountMinor: [...allocations.values()].reduce((sum, minor) => sum + minor, 0) };
      }
    }
    const totals = await client.query<{ subtotal_minor: string; final_minor: string }>(
      `SELECT COALESCE(sum(original_unit_minor),0)::text AS subtotal_minor,
              COALESCE(sum(final_unit_minor),0)::text AS final_minor FROM order_items WHERE order_id=$1`, [orderId],
    );
    return { subtotalMinor: Number(totals.rows[0]?.subtotal_minor || 0), finalMinor: Number(totals.rows[0]?.final_minor || 0), ...(manualBenefit ? { manualBenefit } : {}) };
  }

  private async syncAdminOrderItems(
    client: PoolClient,
    orderId: string,
    orderCode: string,
    raw: Record<string, unknown>,
    previousStatus: string | null,
    nextStatus: string,
  ): Promise<void> {
    const directCodes = Array.isArray(raw.items)
      ? raw.items.map((value) => String(value || "").trim()).filter(Boolean)
      : [];
    const snapshots = Array.isArray(raw.priceSnapshot)
      ? raw.priceSnapshot as Record<string, unknown>[]
      : [];
    const snapshotCodes = snapshots
      .map((row) => String(row.itemCode || "").trim())
      .filter(Boolean);
    const desiredCodes = [...new Set(directCodes.length ? directCodes : snapshotCodes)];

    if (!desiredCodes.length) {
      if (!previousStatus) {
        throw new AppError(
          422,
          "ORDER_ITEMS_REQUIRED",
          "A manual order must contain at least one physical item",
        );
      }
      return;
    }

    const currentResult = await client.query<{
      item_code: string;
      inventory_item_id: string;
    }>(
      `SELECT item_code, inventory_item_id
         FROM order_items
        WHERE order_id=$1
        ORDER BY created_at, id
        FOR UPDATE`,
      [orderId],
    );
    const currentCodes = currentResult.rows.map((row) => row.item_code);
    const currentSet = new Set(currentCodes);
    const desiredSet = new Set(desiredCodes);
    const changed =
      currentCodes.length !== desiredCodes.length ||
      currentCodes.some((code) => !desiredSet.has(code));

    if (
      changed &&
      previousStatus &&
      ["Delivered", "Returned"].includes(previousStatus)
    ) {
      throw new AppError(
        409,
        "ORDER_ITEMS_LOCKED",
        "Delivered or returned orders cannot have their physical items replaced",
      );
    }

    const inventoryResult = await client.query<{
      id: string;
      item_code: string;
      model_id: string;
      color: string;
      size: string;
      status: string;
      order_id: string | null;
      model_name: string;
      cost_snapshot_minor: string;
      selling_minor: string;
      discount_percent: string;
    }>(
      `SELECT i.id, i.item_code, i.model_id, i.color, i.size, i.status, i.order_id,
              m.name AS model_name, i.cost_snapshot_minor::text,
              m.selling_minor::text, m.discount_percent::text
         FROM inventory_items i
         JOIN catalog_models m ON m.model_id=i.model_id
        WHERE i.item_code = ANY($1::text[])
          AND i.active
          AND NOT i.is_archived
          AND NOT i.is_deleted
        FOR UPDATE OF i`,
      [desiredCodes],
    );
    if (inventoryResult.rows.length !== desiredCodes.length) {
      const found = new Set(inventoryResult.rows.map((row) => row.item_code));
      const missing = desiredCodes.filter((code) => !found.has(code));
      throw new AppError(
        409,
        "ORDER_ITEM_NOT_FOUND",
        `Physical item(s) not found: ${missing.join(", ")}`,
      );
    }

    const inventoryByCode = new Map(
      inventoryResult.rows.map((row) => [row.item_code, row]),
    );
    // Historical order_items are not proof of current physical ownership.
    for (const code of currentCodes) {
      const item = inventoryByCode.get(code);
      if (item && (item.order_id !== orderCode ||
          !["processing/held", "sold"].includes(String(item.status).toLowerCase()))) {
        throw new AppError(409, "ORDER_ITEM_OWNERSHIP_CHANGED", "An item belongs to another sale, cart or return; refresh the order before editing its items");
      }
    }
    const snapshotByCode = new Map(
      snapshots
        .map((row) => [String(row.itemCode || "").trim(), row] as const)
        .filter(([code]) => Boolean(code)),
    );

    const removedCodes = currentCodes.filter((code) => !desiredSet.has(code));
    if (removedCodes.length) {
      await client.query(
        "DELETE FROM order_items WHERE order_id=$1 AND item_code = ANY($2::text[])",
        [orderId, removedCodes],
      );
      await client.query(
        `UPDATE inventory_items
            SET status='In stock',
                order_id=NULL,
                cart_reservation_id=NULL,
                reservation_until=NULL,
                version=version+1,
                updated_at=now()
          WHERE item_code = ANY($1::text[])
            AND order_id=$2
            AND lower(status) <> 'sold'`,
        [removedCodes, orderCode],
      );
    }

    for (const code of desiredCodes) {
      if (currentSet.has(code)) continue;
      const item = inventoryByCode.get(code)!;
      const itemStatus = String(item.status || "").toLowerCase();
      const available =
        itemStatus === "in stock" ||
        (
          itemStatus === "processing/held" &&
          String(item.order_id || "") === orderCode
        );
      if (!available) {
        throw new AppError(
          409,
          "ORDER_ITEM_UNAVAILABLE",
          `${code} is already reserved, sold, damaged, or assigned elsewhere`,
        );
      }

      const snapshot = snapshotByCode.get(code) || {};
      const originalUnitMinor = Number.isFinite(Number(snapshot.originalUnitPrice))
        ? Math.max(0, Math.round(Number(snapshot.originalUnitPrice) * 100))
        : Number(item.selling_minor);
      const modelDiscountPercent = Number.isFinite(Number(snapshot.discountPercent))
        ? Math.min(100, Math.max(0, Number(snapshot.discountPercent)))
        : Number(item.discount_percent || 0);
      const finalUnitMinor = Number.isFinite(Number(snapshot.finalUnitPrice))
        ? Math.max(0, Math.round(Number(snapshot.finalUnitPrice) * 100))
        : finalModelPriceMinor(originalUnitMinor, modelDiscountPercent);
      const costSnapshotMinor = Number.isFinite(Number(snapshot.costSnapshot))
        ? Math.max(0, Math.round(Number(snapshot.costSnapshot) * 100))
        : Number(item.cost_snapshot_minor);

      await client.query(
        `INSERT INTO order_items (
           order_id, inventory_item_id, item_code, model_id, model_name,
           color, size, original_unit_minor, model_discount_percent,
           final_unit_minor, cost_snapshot_minor
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          orderId,
          item.id,
          item.item_code,
          item.model_id,
          String(snapshot.name || item.model_name),
          item.color,
          item.size,
          originalUnitMinor,
          modelDiscountPercent,
          finalUnitMinor,
          costSnapshotMinor,
        ],
      );
    }

    if (nextStatus === "Cancelled") {
      await client.query(
        `UPDATE inventory_items
            SET status='In stock',
                order_id=NULL,
                return_request_id=NULL,
                cart_reservation_id=NULL,
                reservation_until=NULL,
                version=version+1,
                updated_at=now()
          WHERE item_code = ANY($1::text[])
            AND order_id=$2
            AND lower(status) <> 'sold'`,
        [desiredCodes, orderCode],
      );
    } else if (nextStatus === "Refused") {
      await client.query(
        `UPDATE inventory_items
            SET status='Return Inspection',
                order_id=$2,
                cart_reservation_id=NULL,
                reservation_until=NULL,
                version=version+1,
                updated_at=now()
          WHERE item_code = ANY($1::text[])
            AND lower(status) <> 'sold'`,
        [desiredCodes, orderCode],
      );
    } else if (nextStatus !== "Delivered" && nextStatus !== "Returned") {
      await client.query(
        `UPDATE inventory_items
            SET status='Processing/Held',
                order_id=$2,
                cart_reservation_id=NULL,
                reservation_until=NULL,
                version=version+1,
                updated_at=now()
          WHERE item_code = ANY($1::text[])
            AND lower(status) <> 'sold'`,
        [desiredCodes, orderCode],
      );
    }

    if (changed || desiredCodes.some((code) => !currentSet.has(code))) {
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
      );
    }
  }

  private async syncSetDartCardOrderStatus(
    client: PoolClient,
    orderId: string,
    orderCode: string,
    previousStatus: string | null,
    nextStatus: string,
    parentPromotion: Record<string, unknown> | null,
  ): Promise<void> {
    const usages = await client.query<{
      id: string;
      card_code: string;
      piece_count: number;
      returned_piece_count: number;
      status: string;
      item_codes: string[];
    }>(
      `SELECT slu.id::text,slu.card_code,slu.piece_count,slu.returned_piece_count,slu.status,
              COALESCE((
                SELECT array_agg(oi.item_code ORDER BY oi.created_at,oi.id)
                  FROM order_set_components osc
                  JOIN order_items oi ON oi.id=osc.order_item_id
                 WHERE osc.group_id=slu.order_set_group_id
              ),ARRAY[]::text[]) AS item_codes
         FROM set_loyalty_usage slu
        WHERE slu.order_id=$1
        ORDER BY slu.id
        FOR UPDATE OF slu`,
      [orderId],
    );
    if (!usages.rows.length) return;

    for (const usage of usages.rows) {
      const parentOwnsAggregate =
        String(orderBenefit(parentPromotion, "Dart Card")?.cardId || "") === usage.card_code;
      const activePieces = Math.max(0, Number(usage.piece_count) - Number(usage.returned_piece_count));
      const shouldDeliver = nextStatus === "Delivered" && previousStatus !== "Delivered";
      const shouldRelease = ["Cancelled", "Refused"].includes(nextStatus) && usage.status !== "Released";
      const shouldReReserve = previousStatus === "Delivered" && nextStatus !== "Delivered" && !["Cancelled", "Refused"].includes(nextStatus);

      if (!parentOwnsAggregate && (shouldDeliver || (shouldRelease && usage.status === "Used") || shouldReReserve)) {
        const cardResult = await client.query<{ record_id: string; payload: Record<string, unknown> }>(
          `SELECT record_id,payload FROM loyalty_cards
            WHERE COALESCE(payload->>'cardId',payload->>'id',record_id)=$1
            ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
          [usage.card_code],
        );
        const cardRow = cardResult.rows[0];
        if (cardRow) {
          const card = { ...(cardRow.payload || {}) };
          const current = Math.max(0, Number(card.purchasedItems || 0));
          const codes = Array.isArray(card.requestedProducts) ? card.requestedProducts.map(String) : [];
          if (shouldDeliver) {
            card.purchasedItems = String(current + activePieces);
            card.requestedProducts = [...new Set([...codes, ...usage.item_codes])];
          } else {
            card.purchasedItems = String(Math.max(0, current - activePieces));
            const removed = new Set(usage.item_codes);
            card.requestedProducts = codes.filter((code) => !removed.has(code));
          }
          const limit = Number(card.itemLimit || card.purchasedLimit || 10);
          const expiry = flexibleDateExpiry(card.expDate || card.expiresAt);
          card.status = Number(card.purchasedItems || 0) >= limit || Boolean(expiry && expiry < Date.now()) ? "Expired" : "Active";
          await client.query(
            `UPDATE loyalty_cards SET payload=$2::jsonb,updated_at=now() WHERE record_id=$1`,
            [cardRow.record_id,JSON.stringify(card)],
          );
        }
      }

      if (shouldDeliver) {
        await client.query(`UPDATE set_loyalty_usage SET status='Used',used_at=now(),released_at=NULL,updated_at=now() WHERE id=$1`,[usage.id]);
      } else if (shouldRelease) {
        await client.query(`UPDATE set_loyalty_usage SET status='Released',released_at=now(),updated_at=now() WHERE id=$1`,[usage.id]);
      } else if (shouldReReserve) {
        await client.query(`UPDATE set_loyalty_usage SET status='Reserved',used_at=NULL,released_at=NULL,updated_at=now() WHERE id=$1`,[usage.id]);
      }
    }
  }

  private async restoreSetDartCardReturnedItem(
    client: PoolClient,
    orderId: string,
    orderItemId: string,
    itemCode: string,
    returnRecordId: string,
    parentPromotion: Record<string, unknown> | null,
  ): Promise<boolean> {
    const usageResult = await client.query<{
      id: string;
      card_code: string;
      piece_count: number;
      returned_piece_count: number;
      status: string;
    }>(
      `SELECT slu.id::text,slu.card_code,slu.piece_count,slu.returned_piece_count,slu.status
         FROM order_set_components osc
         JOIN set_loyalty_usage slu ON slu.order_set_group_id=osc.group_id
        WHERE osc.order_item_id=$1 AND slu.order_id=$2
        FOR UPDATE OF slu`,
      [orderItemId,orderId],
    );
    const usage = usageResult.rows[0];
    if (!usage) return false;
    const inserted = await client.query(
      `INSERT INTO set_loyalty_returned_items(order_item_id,usage_id,return_record_id)
       VALUES ($1,$2,$3) ON CONFLICT(order_item_id) DO NOTHING`,
      [orderItemId,usage.id,returnRecordId || null],
    );
    if (!inserted.rowCount) return false;

    const returned = Math.min(Number(usage.piece_count),Number(usage.returned_piece_count)+1);
    await client.query(
      `UPDATE set_loyalty_usage
          SET returned_piece_count=$2,status=CASE WHEN $2>=piece_count THEN 'Released' ELSE status END,
              released_at=CASE WHEN $2>=piece_count THEN now() ELSE released_at END,updated_at=now()
        WHERE id=$1`,[usage.id,returned],
    );

    const parentAlreadyRestores =
      String(orderBenefit(parentPromotion, "Dart Card")?.cardId || "") === usage.card_code;
    if (parentAlreadyRestores) return true;

    const cardResult = await client.query<{ record_id: string; payload: Record<string, unknown> }>(
      `SELECT record_id,payload FROM loyalty_cards
        WHERE COALESCE(payload->>'cardId',payload->>'id',record_id)=$1
        ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,[usage.card_code],
    );
    const cardRow=cardResult.rows[0];
    if (cardRow) {
      const card={...(cardRow.payload||{})};
      card.purchasedItems=String(Math.max(0,Number(card.purchasedItems||0)-1));
      card.requestedProducts=(Array.isArray(card.requestedProducts)?card.requestedProducts:[]).filter((code)=>String(code)!==itemCode);
      const limit=Number(card.itemLimit||card.purchasedLimit||10);
      const expiry=flexibleDateExpiry(card.expDate||card.expiresAt);
      if (Number(card.purchasedItems||0)<limit && (!expiry||expiry>=Date.now())) card.status="Active";
      await client.query(`UPDATE loyalty_cards SET payload=$2::jsonb,updated_at=now() WHERE record_id=$1`,[cardRow.record_id,JSON.stringify(card)]);
    }
    await client.query(
      `INSERT INTO audit_logs(actor_type,action,entity_type,entity_id,metadata)
       VALUES ('system','SET_DART_CARD_PIECE_RESTORED','orders',$1,$2::jsonb)`,
      [orderId,JSON.stringify({itemCode,cardCode:usage.card_code,returnRecordId})],
    );
    return true;
  }

  private async applyOrderStatusTransition(
    client: PoolClient,
    orderId: string,
    orderCode: string,
    previousStatus: string | null,
    nextStatus: string,
    promotion: Record<string, unknown> | null,
    actorId: string | null,
    actorType: "staff" | "representative" | "customer" = "staff",
  ): Promise<void> {
    if (previousStatus === nextStatus) return;

    const ownership = await client.query<{
      item_code: string; order_id: string | null; status: string; cart_reservation_id: string | null;
    }>(
      `SELECT i.item_code,i.order_id,i.status,i.cart_reservation_id
         FROM inventory_items i JOIN order_items oi ON oi.inventory_item_id=i.id
        WHERE oi.order_id=$1 ORDER BY i.id FOR UPDATE OF i`, [orderId],
    );
    if (ownership.rows.some((item) => item.order_id !== orderCode || item.cart_reservation_id
      || !["Processing/Held", "Sold"].includes(item.status))) {
      throw new AppError(409, "ORDER_ITEM_OWNERSHIP_CHANGED", "An item belongs to another sale or return; refresh the order before changing its status");
    }

    const itemRows = await client.query<{
      item_code: string;
      model_id: string;
      color: string;
      size: string;
      discount_source: string;
    }>(
      "SELECT item_code, model_id, color, size, discount_source FROM order_items WHERE order_id=$1 ORDER BY created_at, id",
      [orderId],
    );
    let inventoryChanged = 0;
    if (nextStatus === "Delivered") {
      const updated = await client.query(
        `UPDATE inventory_items i
            SET status='Sold',
                purchase_date=$2,
                order_id=$1,
                version=version+1,
                updated_at=now()
           FROM order_items oi
          WHERE oi.order_id=$3
            AND oi.inventory_item_id=i.id`,
        [orderCode, new Date().toISOString().slice(0, 10), orderId],
      );
      inventoryChanged = updated.rowCount ?? 0;
    } else if (nextStatus === "Cancelled") {
      const updated = await client.query(
        `UPDATE inventory_items i
            SET status='In stock',
                purchase_date=NULL,
                order_id=NULL,
                return_request_id=NULL,
                cart_reservation_id=NULL,
                reservation_until=NULL,
                version=version+1,
                updated_at=now()
           FROM order_items oi
          WHERE oi.order_id=$1
            AND oi.inventory_item_id=i.id`,
        [orderId],
      );
      inventoryChanged = updated.rowCount ?? 0;
    } else if (nextStatus === "Refused") {
      const updated = await client.query(
        `UPDATE inventory_items i
            SET status='Return Inspection',
                purchase_date=NULL,
                cart_reservation_id=NULL,
                reservation_until=NULL,
                version=version+1,
                updated_at=now()
           FROM order_items oi
          WHERE oi.order_id=$1
            AND oi.inventory_item_id=i.id`,
        [orderId],
      );
      inventoryChanged = updated.rowCount ?? 0;

      const contextResult = await client.query<{
        client_code: string | null;
        contact_snapshot: Record<string, unknown>;
        legacy: Record<string, unknown>;
      }>(
        `SELECT c.client_code, o.contact_snapshot, o.legacy
           FROM orders o
           LEFT JOIN customers c ON c.user_id=o.customer_user_id
          WHERE o.id=$1`,
        [orderId],
      );
      const context = contextResult.rows[0];
      const contact = context?.contact_snapshot || {};
      const legacy = context?.legacy || {};
      const reason = String(legacy.refusalReason || "Refused delivery");
      const returnsStateResult = await client.query<{ version: string }>(
        "SELECT version::text FROM dashboard_domain_state WHERE domain='returns' FOR UPDATE",
      );
      const returnsState = returnsStateResult.rows[0];
      const returnsRows = await readRelationalDashboardDomain(
        client,
        "returns",
      ) as Record<string, unknown>[];
      let returnsChanged = false;

      for (const item of itemRows.rows) {
        const exists = returnsRows.some(
          (row) =>
            String(row.orderId || "") === orderCode &&
            String(row.itemCode || "") === item.item_code &&
            !row.isPostDeliveryReturn &&
            !row.isDeleted,
        );
        if (exists) continue;

        const sequence = await client.query<{ value: string }>(
          "SELECT nextval('dart_return_request_seq')::text AS value",
        );
        const returnRecordId = randomUUID();
        const returnId = `R-${sequence.rows[0]!.value}`;
        const createdAt = new Date().toISOString();
        returnsRows.push({
          id: returnRecordId,
          returnId,
          modelId: item.model_id,
          itemCode: item.item_code,
          status: "Pending Inspection",
          date: createdAt.slice(0, 10),
          createdAt,
          clientName: String(contact.name || ""),
          clientId: context?.client_code || "",
          phone1: String(contact.phone1 || ""),
          phone2: String(contact.phone2 || ""),
          email: String(contact.email || ""),
          reason,
          orderId: orderCode,
          isPostDeliveryReturn: false,
          isArchived: false,
          isDeleted: false,
          isChecked: false,
        });
        await client.query(
          "UPDATE inventory_items SET return_request_id=$2 WHERE item_code=$1",
          [item.item_code, returnRecordId],
        );
        returnsChanged = true;
      }

      if (returnsChanged) {
        await client.query(
          `UPDATE dashboard_domain_state
              SET data=$1::jsonb, version=$2, updated_at=now()
            WHERE domain='returns'`,
          [
            JSON.stringify(returnsRows),
            Number(returnsState?.version || 1) + 1,
          ],
        );
      }
    } else if (
      ["New","Accepted","Preparing","Ready for Dispatch","Out With Representative","Representative On The Way","Needs Attention"].includes(nextStatus)
    ) {
      const updated = await client.query(
        `UPDATE inventory_items i
            SET status='Processing/Held',
                purchase_date=NULL,
                order_id=$2,
                version=version+1,
                updated_at=now()
           FROM order_items oi
          WHERE oi.order_id=$1
            AND oi.inventory_item_id=i.id`,
        [orderId, orderCode],
      );
      inventoryChanged = updated.rowCount ?? 0;
    }

    if (inventoryChanged > 0) {
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
      );
    }

    const birthdayBenefit = orderBenefit(promotion, "Birthday");
    const cardBenefit = orderBenefit(promotion, "Dart Card");
    if (birthdayBenefit?.rewardId) {
      const stateResult = await client.query<{ version: string }>(
        "SELECT version::text FROM dashboard_domain_state WHERE domain='birthday_rewards' FOR UPDATE",
      );
      const state = stateResult.rows[0];
      const data = await readRelationalDashboardDomain(
        client,
        "birthday_rewards",
      ) as Record<string, unknown>[];
      const reward = data.find((row) => String(row.id || "") === String(birthdayBenefit.rewardId));
      if (reward) {
        const usage = await client.query<{ status: string; order_code: string | null; used_at: Date | null }>(
          `SELECT b.status,o.order_code,b.used_at FROM birthday_discount_usage b
             LEFT JOIN orders o ON o.id=b.order_id
            WHERE b.reward_record_id=$1 ORDER BY b.reward_year DESC LIMIT 1 FOR UPDATE OF b`,
          [String(birthdayBenefit.rewardId)],
        );
        const ledger = usage.rows[0];
        // A Back action is not a full return. Keep the projection consistent
        // with the authoritative usage ledger, including another order's hold.
        if (ledger?.status === "Used") {
          reward.status = "Used";
          reward.usedCount = 1;
          reward.usedAt = ledger.used_at?.toISOString() || reward.usedAt;
          reward.orderId = ledger.order_code || orderCode;
        } else if (ledger?.status === "Released") {
          reward.status = String(reward.expiresAt || "") >= cairoDateKey() ? "Active" : "Expired";
          reward.usedCount = 0;
          reward.usedAt = null;
          reward.orderId = "";
          reward.reservedAt = null;
        } else if (ledger?.status === "Reserved") {
          reward.status = "Reserved";
          reward.usedCount = 0;
          reward.usedAt = null;
          reward.orderId = ledger.order_code || orderCode;
          reward.reservedAt = new Date().toISOString();
        }
        await client.query(
          `UPDATE dashboard_domain_state
              SET data=$1::jsonb, version=$2, updated_at=now()
            WHERE domain='birthday_rewards'`,
          [JSON.stringify(data), Number(state?.version || 1) + 1],
        );
      }
    }

    if (cardBenefit?.cardId) {
      const stateResult = await client.query<{ version: string }>(
        "SELECT version::text FROM dashboard_domain_state WHERE domain='cards' FOR UPDATE",
      );
      const state = stateResult.rows[0];
      const data = await readRelationalDashboardDomain(
        client,
        "cards",
      ) as Record<string, unknown>[];
      const card = data.find(
        (row) => String(row.cardId || row.id || "") === String(cardBenefit.cardId),
      );
      if (card) {
        const reservations = Array.isArray(card.reservedOrders)
          ? card.reservedOrders as Record<string, unknown>[]
          : [];
        const reservation = reservations.find((row) => String(row.orderId || "") === orderCode);
        const discountedItemRows = itemRows.rows.filter(
          (row) => row.discount_source === "Dart Card",
        );
        const discountedItemCodes = discountedItemRows.map((row) => row.item_code);
        const reservedCount = Number(reservation?.itemCount || discountedItemRows.length || 0);
        const removeReservation = () => {
          card.reservedOrders = reservations.filter((row) => String(row.orderId || "") !== orderCode);
          card.reservedItems = Math.max(0, Number(card.reservedItems || 0) - reservedCount);
        };

        if (nextStatus === "Delivered" && previousStatus !== "Delivered") {
          removeReservation();
          card.purchasedItems = String(Number(card.purchasedItems || 0) + reservedCount);
          card.requestedProducts = [
            ...new Set([...(Array.isArray(card.requestedProducts) ? card.requestedProducts : []), ...discountedItemCodes]),
          ];
        } else if (["Cancelled", "Refused"].includes(nextStatus)) {
          removeReservation();
          if (previousStatus === "Delivered") {
            card.purchasedItems = String(Math.max(0, Number(card.purchasedItems || 0) - discountedItemRows.length));
          }
        } else if (previousStatus === "Delivered" && nextStatus !== "Delivered") {
          card.purchasedItems = String(Math.max(0, Number(card.purchasedItems || 0) - discountedItemRows.length));
          if (!reservations.some((row) => String(row.orderId || "") === orderCode)) {
            reservations.push({
              orderId: orderCode,
              itemCount: discountedItemRows.length,
              itemCodes: discountedItemCodes,
              reservedAt: new Date().toISOString(),
            });
            card.reservedOrders = reservations;
            card.reservedItems = Number(card.reservedItems || 0) + discountedItemRows.length;
          }
        }

        const limit = Number(card.itemLimit || card.purchasedLimit || 10);
        const expiry = flexibleDateExpiry(card.expDate);
        const unavailable =
          Number(card.purchasedItems || 0) >= limit ||
          Boolean(expiry && expiry < Date.now());
        card.status = unavailable ? "Expired" : "Active";

        await client.query(
          `UPDATE dashboard_domain_state
              SET data=$1::jsonb, version=$2, updated_at=now()
            WHERE domain='cards'`,
          [JSON.stringify(data), Number(state?.version || 1) + 1],
        );
      }
    }

    await this.syncSetDartCardOrderStatus(
      client,orderId,orderCode,previousStatus,nextStatus,promotion,
    );
    if (nextStatus === "Delivered") await awardPurchaseGoalCard(client, orderId);

    await client.query(
      `INSERT INTO order_events (
         order_id, event_type, from_status, to_status, actor_type, actor_id, metadata
       ) VALUES ($1,'STATUS_CHANGED',$2,$3,$4,$5,$6::jsonb)`,
      [
        orderId,
        previousStatus,
        nextStatus,
        actorType,
        actorId,
        JSON.stringify({ orderCode }),
      ],
    );
    await queueOrderNotifications(client, orderId, "order.status_changed");
  }

  public async customerRoadRoute(customerUserId: string, orderRef: string) {
    return readCustomerRoadRoute(this.pool, customerUserId, orderRef);
  }

  public async customerLiveTracking(customerUserId: string): Promise<{
    capturedAt: string;
    orders: Record<string, unknown>[];
    returns: Record<string, unknown>[];
  }> {
    return readCustomerLiveTracking(this.pool, customerUserId);
  }

  public async customerSnapshot(customerUserId: string): Promise<{
    orders: Record<string, unknown>[];
    returns: unknown[];
    cards: unknown[];
    birthdayRewards: unknown[];
    birthdayMessages: unknown[];
    reviewEligible: boolean;
    purchaseStats: { totalPieces: number; monthlyPieces: number };
    savedAddress: Record<string, unknown> | null;
  }> {
    return readCustomerSnapshot(this.pool, customerUserId);
  }

  public async saveCustomerAddress(
    customerUserId: string,
    address: Record<string, unknown> | null,
    requestId: string,
  ): Promise<Record<string, unknown> | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO customer_preferences (
           customer_user_id, last_address, updated_at
         ) VALUES ($1::uuid,$2::jsonb,now())
         ON CONFLICT (customer_user_id) DO UPDATE SET
           last_address=EXCLUDED.last_address,
           updated_at=now()`,
        [customerUserId, address ? JSON.stringify(address) : null],
      );
      if (address) await client.query(
        `INSERT INTO customer_address_history(customer_user_id,source_key,address)
         VALUES($1,'saved:' || md5($2::jsonb::text),$2::jsonb)
         ON CONFLICT(customer_user_id,source_key) DO NOTHING`, [customerUserId, JSON.stringify(address)],
      );
      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id, metadata
         ) VALUES ('customer',$1::uuid,$2::text,'customer_preferences',$1::uuid::text,$3::text,$4::jsonb)`,
        [
          customerUserId,
          address ? "CUSTOMER_ADDRESS_SAVED" : "CUSTOMER_ADDRESS_CLEARED",
          requestId,
          JSON.stringify({
            governorate: String(address?.governorate || ""),
            hasCoordinates: Boolean(address?.lat && address?.lng),
          }),
        ],
      );
      await client.query("COMMIT");
      return address;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async releaseExpired(client: PoolClient): Promise<void> {
    const result = await client.query(
      `UPDATE inventory_items
          SET status='In stock', cart_reservation_id=NULL, reservation_until=NULL,
              version=version+1, updated_at=now()
        WHERE lower(status)='cart reserved' AND reservation_until <= now()`,
    );
    await client.query("DELETE FROM cart_reservations WHERE expires_at <= now()");
    if ((result.rowCount ?? 0) > 0) {
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
      );
    }
  }
}
