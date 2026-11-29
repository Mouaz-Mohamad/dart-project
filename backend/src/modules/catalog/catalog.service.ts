// DART CODE GUIDE | backend/src/modules/catalog/catalog.service.ts
// الغرض: منطق أعمال خادمي؛ ينفذ القواعد ويقرأ/يكتب PostgreSQL بدل الثقة في المتصفح.
import type { Pool, PoolClient } from "pg";
import { AppError } from "../../http/app-error.js";

export interface CatalogState {
  version: number;
  models: Record<string, unknown>[];
  items: Record<string, unknown>[];
  baseVersion?: number; committedVersion?: number;
  pagination?: { page: number; limit: number; totalModels: number; totalItems: number };
}
export interface CatalogPageQuery {
  page: number; limit: number; q?: string | undefined; category?: string | undefined;
  sort?: "newest" | "price-low" | "price-high" | "name" | undefined;
}
export interface CatalogPatchVersions {
  models: Record<string, number>; items: Record<string, number>;
}

interface PublicCatalogModelRow {
  model_id: string;
  name: string;
  category: string;
  description: string;
  related_model_ids?: unknown;
  selling_minor: string | number;
  discount_percent: string | number;
  low_stock_limit: string | number;
  size_options: unknown[];
  color_options: unknown[];
  size_chart: unknown;
  created_at: Date | string;
  updated_at: Date | string;
}

interface AdminCatalogModelRow extends PublicCatalogModelRow {
  cost_minor: string | number;
  active: boolean;
  is_archived: boolean;
  is_deleted: boolean;
  legacy: Record<string, unknown>;
  version: string | number;
}

interface AdminInventoryItemRow {
  id: string;
  item_code: string;
  model_id: string;
  color: string;
  size: string;
  status: string;
  active: boolean;
  is_archived: boolean;
  is_deleted: boolean;
  cart_reservation_id: string | null;
  reservation_until: Date | string | null;
  order_id: string | null;
  purchase_date: Date | string | null;
  cost_snapshot_minor: string | number;
  client_name: string | null;
  client_code: string | null;
  phone1: string | null;
  phone2: string | null;
  email: string | null;
  legacy: Record<string, unknown>;
  version: string | number;
  created_at: Date | string;
  updated_at: Date | string;
}

function minor(value: unknown): number {
  return Math.max(0, Math.round((Number(value) || 0) * 100));
}

function strictNumber(
  value: unknown,
  field: string,
  options: { integer?: boolean; max?: number } = {},
): number {
  const number = value === undefined || value === null || value === "" ? 0 : Number(value);
  if (
    !Number.isFinite(number) ||
    number < 0 ||
    (options.integer && !Number.isInteger(number)) ||
    (options.max !== undefined && number > options.max)
  ) {
    throw new AppError(422, "CATALOG_NUMBER_INVALID", `${field} has an invalid numeric value`);
  }
  return number;
}

function money(value: unknown): number {
  return Number(value || 0) / 100;
}

export function physicalItemCostSnapshotMinor(
  rawCostSnapshot: unknown,
  modelCostMinor: number,
): number {
  return Number.isFinite(Number(rawCostSnapshot))
    ? minor(rawCostSnapshot)
    : Math.max(0, Math.round(Number(modelCostMinor) || 0));
}

function bool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function text(value: unknown, fallback = ""): string {
  const result = String(value ?? fallback).trim();
  return result || fallback;
}

function timestamp(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(parsed.getTime())) throw new AppError(422, "CATALOG_DATE_INVALID", "Invalid catalogue date");
  return parsed.toISOString();
}

function activeOptionNames(value: unknown): Set<string> {
  return new Set(
    (Array.isArray(value) ? value : [])
      .filter((option) => option && typeof option === "object" && (option as { active?: unknown }).active !== false)
      .map((option) => text((option as { name?: unknown }).name).toLocaleLowerCase())
      .filter(Boolean),
  );
}

export function validateCatalogReplacement(
  models: Record<string, unknown>[],
  items: Record<string, unknown>[],
): void {
  const modelIds = new Set<string>();
  const variants = new Map<string, { colors: Set<string>; sizes: Set<string> }>();
  for (const raw of models) {
    const modelId = text(raw.modelId);
    if (!modelId) throw new AppError(422, "MODEL_ID_REQUIRED", "Model code is required");
    if (modelIds.has(modelId)) {
      throw new AppError(422, "MODEL_ID_DUPLICATE", `Model code ${modelId} appears more than once`);
    }
    modelIds.add(modelId);
    strictNumber(raw.cost, `Model ${modelId} cost`);
    strictNumber(raw.selling, `Model ${modelId} selling price`);
    strictNumber(raw.discount, `Model ${modelId} discount`, { max: 100 });
    strictNumber(raw.lowStockLimit ?? 5, `Model ${modelId} low-stock limit`, { integer: true });
    variants.set(modelId, {
      colors: activeOptionNames(raw.colorOptions),
      sizes: activeOptionNames(raw.sizeOptions),
    });
  }

  const itemIds = new Set<string>();
  const itemCodes = new Set<string>();
  for (const raw of items) {
    const id = text(raw.id);
    const itemCode = text(raw.itemCode);
    const modelId = text(raw.modelId);
    if (!id || !itemCode || !modelId) {
      throw new AppError(422, "ITEM_ID_REQUIRED", "Item id, code and model are required");
    }
    if (itemIds.has(id)) {
      throw new AppError(422, "ITEM_ID_DUPLICATE", `Item id ${id} appears more than once`);
    }
    const normalizedCode = itemCode.toLocaleLowerCase();
    if (itemCodes.has(normalizedCode)) {
      throw new AppError(422, "ITEM_CODE_DUPLICATE", `Item code ${itemCode} appears more than once`);
    }
    itemIds.add(id);
    itemCodes.add(normalizedCode);
    const allowed = variants.get(modelId);
    if (!allowed) {
      throw new AppError(422, "ITEM_MODEL_INVALID", "Every item must reference an existing model");
    }
    if (
      !allowed.colors.has(text(raw.color).toLocaleLowerCase()) ||
      !allowed.sizes.has(text(raw.size).toLocaleLowerCase())
    ) {
      throw new AppError(422, "ITEM_VARIANT_INVALID", `Item ${itemCode} uses a color or size outside its model`);
    }
    if (raw.costSnapshot !== undefined) {
      strictNumber(raw.costSnapshot, `Item ${itemCode} cost snapshot`);
    }
  }
}

export class CatalogService {
  private readonly publicModelCache = new Map<string, { version: number; rows: PublicCatalogModelRow[]; total: number; until: number }>();
  constructor(private readonly pool: Pool) {}

  async version(): Promise<number>;
  async version(withExpiry: true): Promise<{ version: number; reservationsDue: boolean }>;
  async version(withExpiry = false): Promise<number | { version: number; reservationsDue: boolean }> {
    // A CDN version probe is a single read, never a reservation-cleanup transaction.
    // Expiry is reported explicitly so the next full snapshot can release holds.
    const result = await this.pool.query<{ version: string; reservations_due: boolean }>(
      `SELECT version::text,
              EXISTS (SELECT 1 FROM inventory_items WHERE lower(status)='cart reserved'
                      AND reservation_until<=now()) AS reservations_due
         FROM domain_state_versions WHERE domain='catalog_inventory'`,
    );
    const state = { version: Number(result.rows[0]?.version || 1), reservationsDue: Boolean(result.rows[0]?.reservations_due) };
    return withExpiry ? state : state.version;
  }

  async publicCatalog(page?: CatalogPageQuery, retry = 0): Promise<{
    version: number; models: Record<string, unknown>[]; stock: Record<string, number>;
    pagination?: { page: number; limit: number; total: number };
  }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await this.releaseExpiredReservations(client);
      const versionResult = await client.query<{ version: string }>(
        "SELECT version::text FROM domain_state_versions WHERE domain = 'catalog_inventory'",
      );
      const query = page?.q || "", category = page?.category || "";
      const where = `active AND NOT is_archived AND NOT is_deleted
        AND ($1='' OR strpos(lower(model_id || ' ' || name || ' ' || category),lower($1))>0)
        AND ($2='' OR lower(category)=lower($2))`;
      const ordering = page?.sort === "price-low" ? "selling_minor*(100-discount_percent) ASC" :
        page?.sort === "price-high" ? "selling_minor*(100-discount_percent) DESC" :
        page?.sort === "name" ? "name ASC" : "created_at DESC";
      const version = Number(versionResult.rows[0]?.version || 1);
      const cacheKey = JSON.stringify(page || null);
      const cached = this.publicModelCache.get(cacheKey);
      const reusable = cached?.version === version && cached.until > Date.now();
      const modelResult = reusable ? { rows: cached.rows } : await client.query<PublicCatalogModelRow>(
        `SELECT model_id, name, category, description, selling_minor, discount_percent,
                low_stock_limit, size_options, color_options, size_chart, created_at, updated_at,
                legacy->'relatedModelIds' AS related_model_ids
           FROM catalog_models
          WHERE ${where}
          ORDER BY ${ordering}, model_id ASC ${page ? "LIMIT $3 OFFSET $4" : ""}`,
        page ? [query, category, page.limit, (page.page-1)*page.limit] : [query, category],
      );
      const stockResult = await client.query<{ model_id: string; color: string; size: string; quantity: string }>(
        `SELECT model_id, color, size, count(*)::text AS quantity
           FROM inventory_items
          WHERE active AND NOT is_archived AND NOT is_deleted AND lower(status) = 'in stock'
            AND model_id=ANY($1::text[])
          GROUP BY model_id, color, size`,
        [modelResult.rows.map((row) => row.model_id)],
      );
      const stock: Record<string, number> = {};
      for (const row of stockResult.rows) {
        stock[JSON.stringify([row.model_id, row.color, row.size])] = Number(row.quantity);
      }
      const total = page ? reusable ? { rows: [{ total: String(cached.total) }] } : await client.query<{ total: string }>(
        `SELECT count(*)::text AS total FROM catalog_models WHERE ${where}`, [query, category],
      ) : undefined;
      const payload = {
        ...(page ? { pagination: { page: page.page, limit: page.limit, total: Number(total?.rows[0]?.total || 0) } } : {}),
        version: Number(versionResult.rows[0]?.version || 1),
        models: modelResult.rows.map((row) => ({
          modelId: row.model_id,
          name: row.name,
          category: row.category,
          description: row.description,
          relatedModelIds: Array.isArray(row.related_model_ids) ? row.related_model_ids.filter((id): id is string => typeof id === "string" && id !== row.model_id).slice(0, 12) : [],
          selling: money(row.selling_minor),
          discount: Number(row.discount_percent || 0),
          lowStockLimit: Number(row.low_stock_limit || 5),
          sizeOptions: row.size_options || [],
          colorOptions: row.color_options || [],
          sizeChart: row.size_chart,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
        stock,
      };
      await client.query("COMMIT");
      if (!reusable && Buffer.byteLength(JSON.stringify(modelResult.rows)) <= 128 * 1024) {
        for (const [key, value] of this.publicModelCache) if (value.version !== version || value.until <= Date.now()) this.publicModelCache.delete(key);
        if (this.publicModelCache.size >= 20) this.publicModelCache.delete(this.publicModelCache.keys().next().value!);
        this.publicModelCache.set(cacheKey, { version, rows: modelResult.rows,
          total: Number(total?.rows[0]?.total || modelResult.rows.length), until: Date.now()+10_000 });
      }
      return payload;
    } catch (error) {
      await client.query("ROLLBACK");
      if (retry < 1 && error && typeof error === "object" && "code" in error &&
        ["40001", "40P01"].includes(String(error.code))) return this.publicCatalog(page, retry+1);
      throw error;
    } finally {
      client.release();
    }
  }

  async serial(itemCode: string): Promise<Record<string, unknown> | null> {
    const result = await this.pool.query<{
      item_code: string;
      model_id: string;
      model_name: string;
      color: string;
      size: string;
    }>(
      `SELECT i.item_code, i.model_id, m.name AS model_name, i.color, i.size
         FROM inventory_items i
         JOIN catalog_models m ON m.model_id=i.model_id
        WHERE lower(i.item_code)=lower($1)
          AND lower(i.status)='sold'
          AND i.active
          AND NOT i.is_archived
          AND NOT i.is_deleted
        LIMIT 1`,
      [itemCode.trim()],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      itemCode: row.item_code,
      modelId: row.model_id,
      modelName: row.model_name,
      color: row.color,
      size: row.size,
      ownerName: "Dart Customer",
    };
  }

  async damageAction(
    damageRef: string,
    status: "Repaired" | "Destroyed",
    actorId: string,
    requestId: string,
  ): Promise<{ damage: Record<string, unknown>; item: Record<string, unknown> }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const damageStateResult = await client.query<{ version: string; data: unknown[] }>(
        "SELECT version::text, data FROM dashboard_domain_state WHERE domain='damage'",
      );
      const damageState = damageStateResult.rows[0];
      const damageRows = Array.isArray(damageState?.data)
        ? damageState!.data as Record<string, unknown>[]
        : [];
      const damage = damageRows.find(
        (row) =>
          String(row.id || "") === damageRef ||
          String(row.damageId || "") === damageRef,
      );
      if (!damage || damage.isDeleted) {
        throw new AppError(404, "DAMAGE_NOT_FOUND", "Damage record not found");
      }
      if (!["Damaged", "Repaired", "Destroyed"].includes(String(damage.status || ""))) {
        throw new AppError(409, "DAMAGE_STATE_INVALID", "Damage record is not in a manageable state");
      }

      const itemCode = String(damage.itemCode || "").trim();
      const itemResult = await client.query<{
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
          FOR UPDATE`,
        [itemCode],
      );
      const item = itemResult.rows[0];
      if (!item) {
        throw new AppError(404, "DAMAGE_ITEM_NOT_FOUND", "Damaged physical item not found");
      }

      const previousStatus = String(damage.status || "Damaged");
      const now = new Date().toISOString();
      damage.status = status;
      damage.updatedAt = now;
      if (status === "Repaired") {
        damage.repairDate = now;
        damage.destroyedAt = null;
        await client.query(
          `UPDATE inventory_items
              SET status='In stock',
                  active=true,
                  is_archived=false,
                  is_deleted=false,
                  order_id=NULL,
                  purchase_date=NULL,
                  cart_reservation_id=NULL,
                  reservation_until=NULL,
                  return_request_id=NULL,
                  version=version+1,
                  updated_at=now()
            WHERE id=$1`,
          [item.id],
        );
      } else {
        damage.destroyedAt = now;
        await client.query(
          `UPDATE inventory_items
              SET status='Destroyed',
                  active=false,
                  cart_reservation_id=NULL,
                  reservation_until=NULL,
                  version=version+1,
                  updated_at=now()
            WHERE id=$1`,
          [item.id],
        );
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
          "Damage records changed while this action was being saved; reload and retry",
        );
      }
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
      );
      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id,
           old_values, new_values, metadata
         ) VALUES ('staff',$1,'DAMAGE_STATUS_CHANGED','damage',$2,$3,$4::jsonb,$5::jsonb,$6::jsonb)`,
        [
          actorId,
          String(damage.id || damageRef),
          requestId,
          JSON.stringify({ status: previousStatus }),
          JSON.stringify({ status }),
          JSON.stringify({ itemCode }),
        ],
      );
      await client.query("COMMIT");
      return {
        damage,
        item: {
          id: item.id,
          itemCode: item.item_code,
          modelId: item.model_id,
          color: item.color,
          size: item.size,
          status: status === "Repaired" ? "In stock" : "Destroyed",
        },
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async adminState(selection?: { modelIds?: string[]; itemIds?: string[]; page?: CatalogPageQuery }, retry = 0): Promise<CatalogState> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await this.releaseExpiredReservations(client);
      const versionResult = await client.query<{ version: string }>(
        "SELECT version::text FROM domain_state_versions WHERE domain = 'catalog_inventory'",
      );
      const paging = selection?.page, query = paging?.q || "";
      const models = await client.query<AdminCatalogModelRow>(
        `SELECT model_id, name, category, description, cost_minor, selling_minor, discount_percent,
                low_stock_limit, size_options, color_options, size_chart, active, is_archived,
                is_deleted, legacy, version, created_at, updated_at
           FROM catalog_models
          WHERE ($1::text[] IS NULL OR model_id=ANY($1::text[]))
            AND ($2='' OR strpos(lower(model_id || ' ' || name),lower($2))>0)
          ORDER BY created_at DESC, model_id ASC ${paging ? "LIMIT $3 OFFSET $4" : ""}`,
        paging ? [selection?.modelIds ?? null, query, paging.limit, (paging.page-1)*paging.limit] : [selection?.modelIds ?? null, query],
      );
      const items = await client.query<AdminInventoryItemRow>(
        `SELECT i.id, i.item_code, i.model_id, i.color, i.size, i.status, i.active, i.is_archived, i.is_deleted,
                i.cart_reservation_id, i.reservation_until, i.order_id, i.purchase_date,
                i.cost_snapshot_minor, i.legacy, i.version, i.created_at, i.updated_at,
                COALESCE(NULLIF(o.contact_snapshot->>'name',''), c.full_name) AS client_name,
                c.client_code,
                NULLIF(o.contact_snapshot->>'phone1','') AS phone1,
                NULLIF(o.contact_snapshot->>'phone2','') AS phone2,
                NULLIF(o.contact_snapshot->>'email','') AS email
           FROM inventory_items i
           LEFT JOIN orders o ON o.order_code=i.order_id
           LEFT JOIN customers c ON c.user_id=o.customer_user_id
          WHERE ($1::text[] IS NULL OR i.id=ANY($1::text[]))
            AND ($2='' OR strpos(lower(i.item_code || ' ' || i.model_id || ' ' || i.color || ' ' || i.size),lower($2))>0)
          ORDER BY i.created_at DESC, i.id ASC ${paging ? "LIMIT $3 OFFSET $4" : ""}`,
        paging ? [selection?.itemIds ?? null, query, paging.limit, (paging.page-1)*paging.limit] : [selection?.itemIds ?? null, query],
      );
      const totals = paging ? await client.query<{ models: string; items: string }>(
        `SELECT
          (SELECT count(*)::text FROM catalog_models WHERE $1='' OR strpos(lower(model_id || ' ' || name),lower($1))>0) AS models,
          (SELECT count(*)::text FROM inventory_items WHERE $1='' OR strpos(lower(item_code || ' ' || model_id || ' ' || color || ' ' || size),lower($1))>0) AS items`, [query],
      ) : undefined;
      const state = {
        ...(paging ? { pagination: { page: paging.page, limit: paging.limit,
          totalModels: Number(totals?.rows[0]?.models || 0), totalItems: Number(totals?.rows[0]?.items || 0) } } : {}),
        version: Number(versionResult.rows[0]?.version || 1),
        models: models.rows.map((row) => ({
          ...row.legacy,
          modelId: row.model_id,
          name: row.name,
          category: row.category,
          description: row.description,
          cost: money(row.cost_minor),
          selling: money(row.selling_minor),
          discount: Number(row.discount_percent || 0),
          lowStockLimit: Number(row.low_stock_limit || 5),
          sizeOptions: row.size_options || [],
          colorOptions: row.color_options || [],
          sizeChart: row.size_chart,
          active: row.active,
          isArchived: row.is_archived,
          isDeleted: row.is_deleted,
          version: Number(row.version),
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
        items: items.rows.map((row) => ({
          ...row.legacy,
          id: row.id,
          itemCode: row.item_code,
          modelId: row.model_id,
          color: row.color,
          size: row.size,
          status: row.status,
          active: row.active,
          isArchived: row.is_archived,
          isDeleted: row.is_deleted,
          cartReservationId: row.cart_reservation_id || undefined,
          reservationUntil: row.reservation_until || undefined,
          orderId: row.order_id || undefined,
          clientName: row.client_name || undefined,
          clientId: row.client_code || undefined,
          phone1: row.phone1 || undefined,
          phone2: row.phone2 || undefined,
          email: row.email || undefined,
          purchaseDate: row.purchase_date || undefined,
          costSnapshot: money(row.cost_snapshot_minor),
          version: Number(row.version),
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
      };
      await client.query("COMMIT");
      return state;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (retry < 1 && error && typeof error === "object" && "code" in error &&
        ["40001", "40P01"].includes(String(error.code))) return this.adminState(selection, retry+1);
      throw error;
    } finally {
      client.release();
    }
  }

  async replaceState(expectedVersion: number, models: Record<string, unknown>[], items: Record<string, unknown>[], actorId: string, requestId: string, patch?: CatalogPatchVersions, costWritable = true): Promise<CatalogState> {
    const client = await this.pool.connect();
    let committedVersion = 0;
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('dart:admin-state-bulk-write'))",
      );
      const relatedIds = models.flatMap((row) => {
        const values = row.relatedModelIds ?? [];
        if (!Array.isArray(values) || values.length > 12 || values.some((value) => typeof value !== "string" || !value.trim() || value.length > 160)
          || new Set(values).size !== values.length || values.includes(text(row.modelId))) {
          throw new AppError(422, "RELATED_MODELS_INVALID", "Choose up to 12 different models, excluding the current model");
        }
        return values as string[];
      });
      if (relatedIds.length) {
        const known = await client.query<{ model_id: string }>("SELECT model_id FROM catalog_models WHERE model_id=ANY($1::text[]) AND NOT is_deleted", [relatedIds]);
        const valid = new Set([...known.rows.map((row) => row.model_id), ...models.filter((row) => !row.isDeleted).map((row) => text(row.modelId))]);
        if (relatedIds.some((id) => !valid.has(id))) throw new AppError(422, "RELATED_MODEL_NOT_FOUND", "A related model no longer exists");
      }
      const referenced = [...new Set([...models.map((row) => text(row.modelId)), ...items.map((row) => text(row.modelId))])];
      if (!costWritable) {
        const costs = await client.query<{ model_id: string; cost_minor: string }>(
          "SELECT model_id,cost_minor::text FROM catalog_models WHERE model_id=ANY($1::text[]) ORDER BY model_id FOR UPDATE", [referenced],
        );
        const byId = new Map(costs.rows.map(row => [row.model_id, Number(row.cost_minor)]));
        models = models.map(raw => {
          const saved = byId.get(text(raw.modelId));
          if (saved === undefined) throw new AppError(403, "MODEL_COST_PERMISSION_REQUIRED", "Cost access is required to create a model");
          return { ...raw, cost: money(saved) };
        });
        // Acquisition costs are server-derived for new stock and immutable for
        // existing pieces. A redacted browser projection can never zero them.
        items = items.map(raw => { const next = { ...raw }; delete next.costSnapshot; return next; });
      }
      let validationModels = models;
      let previousRecords: Record<string, unknown> | undefined;
      if (patch) {
        const existingModels = await client.query<AdminCatalogModelRow>(
          "SELECT * FROM catalog_models WHERE model_id=ANY($1::text[]) ORDER BY model_id FOR UPDATE", [referenced],
        );
        const currentModels = new Map(existingModels.rows.map((row) => [row.model_id, row]));
        for (const raw of models) {
          if (patch.models[text(raw.modelId)] !== Number(currentModels.get(text(raw.modelId))?.version || 0)) {
            throw new AppError(409, "CATALOG_VERSION_CONFLICT", "A model changed; reload and retry");
          }
        }
        const existingItems = await client.query<AdminInventoryItemRow>(
          "SELECT * FROM inventory_items WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE", [items.map((row) => text(row.id))],
        );
        const currentItems = new Map(existingItems.rows.map((row) => [row.id, row]));
        for (const raw of items) {
          const current = currentItems.get(text(raw.id));
          if (patch.items[text(raw.id)] !== Number(current?.version || 0)) {
            throw new AppError(409, "CATALOG_VERSION_CONFLICT", "A physical item changed; reload and retry");
          }
          if (!current && (text(raw.status, "In stock").toLowerCase() !== "in stock" || raw.orderId || raw.cartReservationId || raw.reservationUntil)) {
            throw new AppError(422, "ITEM_STATE_INVALID", "New inventory must start in stock without an order or reservation");
          }
          if (current && raw.costSnapshot !== undefined && minor(raw.costSnapshot) !== Number(current.cost_snapshot_minor)) {
            throw new AppError(409, "ITEM_COST_IMMUTABLE", "A physical item's acquisition cost is immutable");
          }
          if (current && (current.order_id || current.cart_reservation_id ||
            ["sold", "processing/held", "return inspection", "cart reserved"].includes(current.status.toLowerCase())) &&
            (bool(raw.active, true) !== current.active || bool(raw.isArchived) !== current.is_archived || bool(raw.isDeleted) !== current.is_deleted)) {
            throw new AppError(409, "ITEM_STATE_PROTECTED", "Reserved or historical inventory must use its workflow action");
          }
        }
        previousRecords = {
          models: existingModels.rows.filter((row) => models.some((raw) => text(raw.modelId)===row.model_id)).map(({ legacy: _legacy, ...row }) => row),
          items: existingItems.rows.map(({ legacy: _legacy, ...row }) => row),
        };
        validationModels = [...existingModels.rows.filter((row) => !models.some((raw) => text(raw.modelId)===row.model_id)).map((row) => ({
          modelId: row.model_id, cost: money(row.cost_minor), selling: money(row.selling_minor), discount: row.discount_percent,
          lowStockLimit: row.low_stock_limit, sizeOptions: row.size_options, colorOptions: row.color_options,
        })), ...models];
        const changedVariants = models.filter((raw) => {
          const current = currentModels.get(text(raw.modelId));
          return current && (JSON.stringify(raw.colorOptions || []) !== JSON.stringify(current.color_options || []) ||
            JSON.stringify(raw.sizeOptions || []) !== JSON.stringify(current.size_options || []));
        }).map((raw) => text(raw.modelId));
        if (changedVariants.length) {
          const related = await client.query<{ id: string; item_code: string; model_id: string; color: string; size: string }>(
            "SELECT id,item_code,model_id,color,size FROM inventory_items WHERE model_id=ANY($1::text[]) ORDER BY id FOR UPDATE", [changedVariants],
          );
          validateCatalogReplacement(validationModels, [...related.rows.filter((row) => !items.some((raw) => text(raw.id)===row.id)).map((row) => ({
            id: row.id, itemCode: row.item_code, modelId: row.model_id, color: row.color, size: row.size,
          })), ...items]);
        }
      }
      validateCatalogReplacement(validationModels, items);
      const versionSnapshot = await client.query<{ version: string }>(
        patch ? "SELECT version::text FROM domain_state_versions WHERE domain = 'catalog_inventory'" :
          "SELECT version::text FROM domain_state_versions WHERE domain = 'catalog_inventory' FOR UPDATE",
      );
      const currentVersion = Number(versionSnapshot.rows[0]?.version || 1);
      if (!patch && currentVersion !== expectedVersion) {
        throw new AppError(409, "CATALOG_VERSION_CONFLICT", "Catalogue changed on another device; reload and retry");
      }
      if (!patch) {
        const omitted = await client.query<{ missing: boolean }>(`SELECT
          EXISTS(SELECT 1 FROM catalog_models WHERE NOT is_deleted AND NOT (model_id=ANY($1::text[]))) OR
          EXISTS(SELECT 1 FROM inventory_items WHERE NOT is_deleted AND NOT (id=ANY($2::text[]))) AS missing`,
          [models.map(row => text(row.modelId)), items.map(row => text(row.id))]);
        if (omitted.rows[0]?.missing) throw new AppError(409, "CATALOG_SNAPSHOT_INCOMPLETE",
          "Catalogue list is incomplete. Reload it; archive explicit records instead of omitting them.");
      }
      const previousCounts = patch ? undefined : await client.query<{
        model_count: string;
        item_count: string;
      }>(
        `SELECT
           (SELECT count(*)::text FROM catalog_models) AS model_count,
           (SELECT count(*)::text FROM inventory_items) AS item_count`,
      );

      const modelIds = new Set<string>(patch ? validationModels.map((row) => text(row.modelId)) : []);
      const modelCosts = new Map<string, number>(patch ? validationModels.map((row) => [text(row.modelId), minor(row.cost)]) : []);
      for (const raw of models) {
        const modelId = text(raw.modelId);
        if (!modelId) throw new AppError(422, "MODEL_ID_REQUIRED", "Model code is required");
        modelIds.add(modelId);
        modelCosts.set(modelId, minor(raw.cost));
        await client.query(
          `INSERT INTO catalog_models (
             model_id, name, category, description, cost_minor, selling_minor, discount_percent,
             low_stock_limit, size_options, color_options, size_chart, active, is_archived,
             is_deleted, legacy, version, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14,$15::jsonb,1,
                     COALESCE($16::timestamptz, now()), now())
           ON CONFLICT (model_id) DO UPDATE SET
             name=EXCLUDED.name, category=EXCLUDED.category, description=EXCLUDED.description,
             cost_minor=EXCLUDED.cost_minor, selling_minor=EXCLUDED.selling_minor,
             discount_percent=EXCLUDED.discount_percent, low_stock_limit=EXCLUDED.low_stock_limit,
             size_options=EXCLUDED.size_options, color_options=EXCLUDED.color_options,
             size_chart=EXCLUDED.size_chart, active=EXCLUDED.active, is_archived=EXCLUDED.is_archived,
             is_deleted=EXCLUDED.is_deleted, legacy=EXCLUDED.legacy,
             version=catalog_models.version+1, updated_at=now()`,
          [
            modelId, text(raw.name, modelId), text(raw.category), text(raw.description),
            minor(raw.cost), minor(raw.selling), Number(raw.discount) || 0,
            Number(raw.lowStockLimit ?? 5),
            JSON.stringify(Array.isArray(raw.sizeOptions) ? raw.sizeOptions : []),
            JSON.stringify(Array.isArray(raw.colorOptions) ? raw.colorOptions : []),
            JSON.stringify(raw.sizeChart ?? null),
            bool(raw.active, true), bool(raw.isArchived), bool(raw.isDeleted),
            JSON.stringify(raw), timestamp(raw.createdAt),
          ],
        );
      }

      if (!patch && modelIds.size) {
        await client.query(
          "UPDATE catalog_models SET is_deleted=true, active=false, version=version+1, updated_at=now() WHERE NOT (model_id = ANY($1::text[]))",
          [[...modelIds]],
        );
      } else if (!patch) {
        await client.query("UPDATE catalog_models SET is_deleted=true, active=false, version=version+1, updated_at=now()");
      }

      const itemIds = new Set<string>();
      const protectedItems = await client.query<{
        id: string;
        item_code: string;
        model_id: string;
        color: string;
        size: string;
        status: string;
      }>(
        `SELECT id, item_code, model_id, color, size, status
           FROM inventory_items
          WHERE id = ANY($1::text[])
            AND (order_id IS NOT NULL OR cart_reservation_id IS NOT NULL
              OR lower(status) IN ('sold','processing/held','return inspection','cart reserved'))
          FOR UPDATE`,
        [items.map((raw) => text(raw.id))],
      );
      const protectedById = new Map(protectedItems.rows.map((row) => [row.id, row]));
      for (const raw of items) {
        const id = text(raw.id);
        const itemCode = text(raw.itemCode);
        const modelId = text(raw.modelId);
        if (!id || !itemCode || !modelId) throw new AppError(422, "ITEM_ID_REQUIRED", "Item id, code and model are required");
        if (!modelIds.has(modelId)) throw new AppError(422, "ITEM_MODEL_INVALID", "Every item must reference an existing model");
        const protectedItem = protectedById.get(id);
        if (
          protectedItem &&
          (protectedItem.item_code !== itemCode ||
            protectedItem.model_id !== modelId ||
            protectedItem.color !== text(raw.color) ||
            protectedItem.size !== text(raw.size))
        ) {
          throw new AppError(
            409,
            "ITEM_IDENTITY_IMMUTABLE",
            `Reserved or historical item ${protectedItem.item_code} cannot change code, model, color or size`,
          );
        }
        itemIds.add(id);
        const requestedStatus = text(raw.status, "In stock");
        const hasReservation =
          requestedStatus.toLowerCase() === "cart reserved" &&
          Boolean(raw.cartReservationId) &&
          Boolean(raw.reservationUntil);
        const status = requestedStatus.toLowerCase() === "cart reserved" && !hasReservation
          ? "In stock"
          : requestedStatus;
        await client.query(
          `INSERT INTO inventory_items (
             id,item_code,model_id,color,size,status,active,is_archived,is_deleted,
             cart_reservation_id,reservation_until,order_id,purchase_date,cost_snapshot_minor,
             legacy,version,created_at,updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamptz,$12,$13,$14,$15::jsonb,1,
                     COALESCE($16::timestamptz, now()),now())
           ON CONFLICT (id) DO UPDATE SET
             item_code=EXCLUDED.item_code,
             model_id=EXCLUDED.model_id,
             color=EXCLUDED.color,
             size=EXCLUDED.size,
             status=CASE
               WHEN lower(inventory_items.status) IN (
                 'cart reserved','processing/held','sold','return inspection'
               )
                 THEN inventory_items.status
               ELSE EXCLUDED.status
             END,
             active=EXCLUDED.active,
             is_archived=EXCLUDED.is_archived,
             is_deleted=EXCLUDED.is_deleted,
             cart_reservation_id=inventory_items.cart_reservation_id,
             reservation_until=inventory_items.reservation_until,
             order_id=inventory_items.order_id,
             purchase_date=inventory_items.purchase_date,
             legacy=EXCLUDED.legacy,
             version=inventory_items.version+1,
             updated_at=now()`,
          [
            id,itemCode,modelId,text(raw.color),text(raw.size),status,
            bool(raw.active,true),bool(raw.isArchived),bool(raw.isDeleted),
            hasReservation ? String(raw.cartReservationId) : null,
            hasReservation ? timestamp(raw.reservationUntil) : null,
            raw.orderId ? String(raw.orderId) : null,
            timestamp(raw.purchaseDate),
            physicalItemCostSnapshotMinor(
              raw.costSnapshot,
              modelCosts.get(modelId) ?? 0,
            ),
            JSON.stringify(raw), timestamp(raw.createdAt),
          ],
        );
      }

      if (!patch && itemIds.size) {
        await client.query(
          `UPDATE inventory_items
              SET is_deleted=true, active=false, version=version+1, updated_at=now()
            WHERE NOT (id = ANY($1::text[]))
              AND order_id IS NULL
              AND cart_reservation_id IS NULL
              AND lower(status) NOT IN ('sold','processing/held','return inspection','cart reserved')`,
          [[...itemIds]],
        );
      } else if (!patch) {
        await client.query(
          `UPDATE inventory_items
              SET is_deleted=true, active=false, version=version+1, updated_at=now()
            WHERE order_id IS NULL
              AND cart_reservation_id IS NULL
              AND lower(status) NOT IN ('sold','processing/held','return inspection','cart reserved')`,
        );
      }

      const versionUpdate = await client.query<{ version: string }>(
        `UPDATE domain_state_versions
            SET version=version+1, updated_at=now()
          WHERE domain='catalog_inventory'
            AND ($2::boolean OR version=$1)
          RETURNING version::text`,
        [expectedVersion, Boolean(patch)],
      );
      if (!versionUpdate.rows[0]) {
        throw new AppError(
          409,
          "CATALOG_VERSION_CONFLICT",
          "Catalogue changed while this update was being saved; reload and retry",
        );
      }
      const next = Number(versionUpdate.rows[0].version);
      await client.query(
        `INSERT INTO audit_logs (
           actor_type, actor_id, action, entity_type, entity_id, request_id,
           old_values, new_values, metadata
         ) VALUES (
           'staff',$1,$6,'catalog_inventory','catalog_inventory',$2,
           $3::jsonb,$4::jsonb,$5::jsonb
         )`,
        [
          actorId,
          requestId,
          JSON.stringify({
            version: currentVersion, ...(previousRecords || {}),
            modelCount: Number(previousCounts?.rows[0]?.model_count || 0),
            itemCount: Number(previousCounts?.rows[0]?.item_count || 0),
          }),
          JSON.stringify({ version: next, modelCount: models.length, itemCount: items.length, ...(patch ? { models, items } : {}) }),
          JSON.stringify({ source: patch ? "dashboard_catalog_patch" : "dashboard_catalog_sync" }),
          patch ? "CATALOG_RECORDS_PATCHED" : "CATALOG_STATE_REPLACED",
        ],
      );
      await client.query("COMMIT");
      committedVersion = next;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    const result = await this.adminState(patch ? {
      modelIds: models.map((row) => text(row.modelId)), itemIds: items.map((row) => text(row.id)),
    } : undefined);
    return patch ? { ...result, baseVersion: committedVersion-1, committedVersion } : result;
  }

  async cleanupReservations(): Promise<void> {
    const client = await this.pool.connect();
    try { await client.query("BEGIN"); await this.releaseExpiredReservations(client); await client.query("COMMIT"); }
    catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  private async releaseExpiredReservations(client: PoolClient): Promise<void> {
    const due = await client.query<{ due: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM inventory_items WHERE lower(status)='cart reserved' AND reservation_until<=now()) AS due",
    );
    if (!due.rows[0]?.due) return;
    const locked = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtext('dart:reservation-cleanup')) AS locked",
    );
    if (!locked.rows[0]?.locked) return;
    const result = await client.query(
      `UPDATE inventory_items
          SET status='In stock', cart_reservation_id=NULL, reservation_until=NULL,
              version=version+1, updated_at=now()
        WHERE lower(status)='cart reserved' AND reservation_until <= now()`,
    );
    if ((result.rowCount ?? 0) > 0) {
      await client.query(
        "UPDATE domain_state_versions SET version=version+1, updated_at=now() WHERE domain='catalog_inventory'",
      );
    }
  }
}
