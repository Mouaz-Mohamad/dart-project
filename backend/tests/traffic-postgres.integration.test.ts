// DART CODE GUIDE | backend/tests/traffic-postgres.integration.test.ts
// الغرض: اختبار SQL والترقيم وتجميع الزيارات على PostgreSQL معزول داخل الذاكرة.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TrafficAnalyticsService } from "../src/modules/analytics/traffic-analytics.service.js";

const migration = readFileSync(new URL("../migrations/0062_traffic_visitor_numbers.sql", import.meta.url), "utf8");
const identityMigration = readFileSync(new URL("../migrations/0101_traffic_browser_customer_identity.sql", import.meta.url), "utf8");
const ids = [1, 2, 3].map(n => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
const accountId = "20000000-0000-4000-8000-000000000001";
let db: PGlite;
let service: TrafficAnalyticsService;

beforeEach(async () => {
  db = new PGlite();
  await db.exec(`CREATE TABLE users(id uuid PRIMARY KEY);
  INSERT INTO users VALUES ('${accountId}');
  CREATE TABLE audit_logs(actor_type text,action text,entity_type text,entity_id text,metadata jsonb);
  CREATE TABLE traffic_analytics_events (
    event_key text UNIQUE, event_type text, visitor_id uuid, session_id uuid, customer_user_id uuid,
    order_code text, reservation_id text, path text, model_id text, color text, size text, quantity int,
    occurred_at timestamptz DEFAULT '2026-11-30T12:00:00Z'
  );
  CREATE TABLE orders (id uuid, customer_user_id uuid, created_at timestamptz, is_deleted bool DEFAULT false, order_source text);
  CREATE TABLE order_items (id uuid, order_id uuid);
  CREATE TABLE customers (user_id uuid, full_name text, client_code text);
  INSERT INTO customers VALUES ('${accountId}', 'Fixture Customer', 'DR-1');
  INSERT INTO traffic_analytics_events (event_key,event_type,visitor_id,session_id,occurred_at) VALUES
    ('visit:${ids[0]}:${ids[0]}','visit','${ids[0]}','${ids[0]}','2026-01-01T00:00:00Z'),
    ('visit:${ids[1]}:${ids[1]}','visit','${ids[1]}','${ids[1]}','2026-06-01T00:00:00Z');
  BEGIN; ${migration} ${identityMigration} COMMIT;`);
  const pool = { connect: async () => ({ query: (sql: string, values: unknown[] = []) => db.query(sql, values), release() {} }) } as unknown as Pool;
  service = new TrafficAnalyticsService(pool);
}, 20_000);
afterEach(async () => { await db?.close(); });

describe("traffic PostgreSQL identity and reporting", () => {
  it("backfills old visitors and retains visit-N codes while repeated/new sessions change only visits", async () => {
    await service.recordEvent({ eventType: "visit", visitorId: ids[0]!, sessionId: ids[1]! }, null);
    await service.recordEvent({ eventType: "visit", visitorId: ids[0]!, sessionId: accountId }, null);
    await service.recordEvent({ eventType: "visit", visitorId: ids[2]!, sessionId: ids[2]! }, null);
    await service.recordEvent({ eventType: "visit", visitorId: ids[1]!, sessionId: accountId }, null);
    const report = await service.report("2026-01-01", "2026-12-31", "hourly");
    expect(report.summary).toMatchObject({ uniqueVisitors: 3, visits: 4 });
    expect(report.visitors.find(row => row.visitorId === ids[0])).toMatchObject({ name: "visit-1", visitorCode: "visit-1", visits: 2 });
    expect(report.visitors.find(row => row.visitorId === ids[1])?.name).toBe("visit-2");
    expect(report.visitors.find(row => row.visitorId === ids[2])?.name).toBe("visit-3");
    expect(report.series).toHaveLength(24);
    expect(report.start).toBe("2026-11-30");
    const shorter = await service.report("2026-11-01", "2026-11-30", "daily");
    expect(shorter.visitors.find(row => row.visitorId === ids[0])?.name).toBe("visit-1");
  });

  it("merges three authenticated browsers under one account without duplicating visit events", async () => {
    for (const id of ids) await service.recordEvent({ eventType: "visit", visitorId: id, sessionId: accountId }, accountId);
    const report = await service.report("2026-01-01", "2026-12-31", "hourly");
    expect(report.summary).toMatchObject({ uniqueVisitors: 1, visits: 3 });
    expect(report.visitors).toHaveLength(1);
    expect(report.visitors[0]).toMatchObject({ name: "Fixture Customer", clientCode: "DR-1", type: "Customer", visits: 3 });
    expect((await db.query("SELECT count(*)::int AS count FROM traffic_analytics_visitors")).rows[0]).toEqual({ count: 3 });
  });

  it("accepts long hourly periods, respects Cairo year boundaries and keeps the ten-year bound", async () => {
    await db.exec(`INSERT INTO traffic_analytics_events (event_key,event_type,visitor_id,occurred_at) VALUES
      ('year-before','visit','${ids[2]}','2026-12-31T21:59:59Z'),
      ('year-start','visit','${ids[2]}','2026-12-31T22:00:00Z'),
      ('year-end','visit','${ids[2]}','2027-12-31T21:59:59Z'),
      ('year-after','visit','${ids[2]}','2027-12-31T22:00:00Z');`);
    const report = await service.report("2027-01-01", "2027-12-31", "hourly");
    expect(report.summary.visits).toBe(2);
    expect(report.series[0]?.visits).toBe(1);
    expect(report.series[23]?.visits).toBe(1);
    await expect(service.report("2027-01-01", "2026-01-01", "hourly")).rejects.toMatchObject({ code: "INVALID_ANALYTICS_RANGE" });
    await expect(service.report("2010-01-01", "2026-12-31", "hourly")).rejects.toMatchObject({ code: "ANALYTICS_RANGE_TOO_LARGE" });
  });

  it("counts only launch-day visits from midnight Cairo and preserves earlier records", async () => {
    await db.exec(`INSERT INTO traffic_analytics_events(event_key,event_type,visitor_id,occurred_at) VALUES
      ('launch-before','visit','${ids[2]}','2026-11-29T21:59:59Z'),
      ('launch-start','visit','${ids[2]}','2026-11-29T22:00:00Z');`);
    const report = await service.report("2026-11-01", "2026-11-30", "daily");
    expect(report).toMatchObject({ start:"2026-11-30", launchDate:"2026-11-30", summary:{visits:1,uniqueVisitors:1} });
    expect(report.series).toHaveLength(1);
    const earlier = await service.report("2026-01-01", "2026-11-29", "hourly");
    expect(earlier.summary.visits).toBe(0);
    expect(earlier.visitors).toEqual([]);
    expect(earlier.series).toEqual([]);
    expect((await db.query("SELECT count(*)::int AS total FROM traffic_analytics_events")).rows[0]).toEqual({total:4});
  });


  it("keeps the known customer after logout, links guest history and preserves another account's visits", async () => {
    const visitorId = ids[2]!;
    await service.recordEvent({ eventType: "visit", visitorId, sessionId: ids[0]! }, null);
    // Login reuses the same event key, so identifying must not add a visit.
    await service.recordEvent({ eventType: "visit", visitorId, sessionId: ids[0]! }, accountId);
    await service.recordEvent({ eventType: "visit", visitorId, sessionId: ids[1]! }, null);
    let report = await service.report("2026-11-30", "2026-11-30", "daily");
    expect(report.summary).toMatchObject({ uniqueVisitors: 1, visits: 2 });
    expect(report.visitors).toHaveLength(1);
    expect(report.visitors[0]).toMatchObject({ name: "Fixture Customer", type: "Customer", visits: 2 });
    const otherId = "20000000-0000-4000-8000-000000000002";
    await db.exec(`INSERT INTO users VALUES ('${otherId}');
      INSERT INTO customers VALUES ('${otherId}','Second Customer','DR-2');`);
    await service.recordEvent({ eventType: "visit", visitorId, sessionId: ids[2]! }, otherId);
    await service.recordEvent({ eventType: "visit", visitorId, sessionId: otherId }, null);
    report = await service.report("2026-11-30", "2026-11-30", "daily");
    expect(report.summary).toMatchObject({ uniqueVisitors: 2, visits: 4 });
    expect(report.visitors.map(row => [row.name, row.visits]).sort()).toEqual([
      ["Fixture Customer", 2], ["Second Customer", 2],
    ]);
  });

  it("starts all traffic and commerce metrics anew, retaining historical events and orders", async () => {
    await db.exec(`INSERT INTO orders VALUES ('${accountId}','${accountId}','2026-11-29T21:59:59Z',false,'Website');
      INSERT INTO order_items VALUES ('${accountId}','${accountId}');`);
    const report = await service.report("2026-11-01", "2026-11-30", "daily");
    expect(report.summary).toMatchObject({ uniqueVisitors: 0, visits: 0, ordersPlaced: 0, orderedPieces: 0, itemsAdded: 0 });
    expect(report.series).toHaveLength(1);
    expect((await db.query("SELECT count(*)::int AS total FROM orders")).rows[0]).toEqual({ total: 1 });
  });

  it("protects visitor mappings with RLS and exposes no table/sequence privileges to PUBLIC", async () => {
    const result = await db.query<{ enabled: boolean; public_access: boolean }>(`SELECT c.relrowsecurity AS enabled,
      EXISTS (SELECT 1 FROM aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) WHERE grantee=0) AS public_access
      FROM pg_class c WHERE c.relname='traffic_analytics_visitors'`);
    expect(result.rows[0]).toEqual({ enabled: true, public_access: false });
  });
});
