import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readCustomerRoadRoute } from "../src/modules/commerce/commerce.customer-queries.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
function provider() {
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ routes: [{ legs: [{ steps: [{ geometry: {
    coordinates: [[31, 30], [31.01, 30.01]],
  } }] }] }] }) }));
  vi.stubGlobal("fetch", fetch); return fetch;
}
describe("bounded road geometry reads", () => {
  it("coalesces concurrent viewers, reuses on-road movement and recalculates off road, expiry or destination changes", async () => {
    vi.resetModules(); const { fetchRoadRoute } = await import("../src/modules/commerce/road-routing-provider.js");
    vi.useFakeTimers(); const fetch = provider();
    const points = [{ latitude: 30, longitude: 31 }, { latitude: 30.01, longitude: 31.01 }];
    await Promise.all([fetchRoadRoute(points), fetchRoadRoute(points)]); expect(fetch).toHaveBeenCalledTimes(1);
    await fetchRoadRoute([{ latitude: 30.005, longitude: 31.005 }, points[1]!]); expect(fetch).toHaveBeenCalledTimes(1);
    await fetchRoadRoute([{ latitude: 30.02, longitude: 31 }, points[1]!]); expect(fetch).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60001); await fetchRoadRoute(points); expect(fetch).toHaveBeenCalledTimes(3);
    await fetchRoadRoute([points[0]!, { latitude: 30.02, longitude: 31.02 }]); expect(fetch).toHaveBeenCalledTimes(4);
    await expect(fetchRoadRoute([{ latitude: NaN, longitude: 31 }, points[1]!])).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it("does not cache provider failures", async () => {
    vi.resetModules(); const { fetchRoadRoute } = await import("../src/modules/commerce/road-routing-provider.js");
    const fetch = provider(); fetch.mockRejectedValueOnce(new Error("offline"));
    const points = [{ latitude: 30, longitude: 31 }, { latitude: 30.01, longitude: 31.01 }];
    await expect(fetchRoadRoute(points)).rejects.toThrow(); await fetchRoadRoute(points);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("rechecks actual ownership, started status, archival and fresh accurate GPS before every cached customer route", async () => {
    const fetch = provider(), db = new PGlite();
    const pool = { query: (sql: string, values: unknown[]) => db.query(sql, values) } as unknown as Pool;
    try {
      await db.exec(`CREATE TABLE orders(id text, order_code text, customer_user_id text, representative_user_id text,
        status text, is_deleted boolean, is_archived boolean, address_snapshot jsonb);
        CREATE TABLE representative_locations(representative_user_id text, latitude float8, longitude float8,
        updated_at timestamptz, accuracy_meters float8);
        INSERT INTO orders VALUES ('id','K-1','owner','rep','Representative On The Way',false,false,'{"latitude":30.01,"longitude":31.01}');
        INSERT INTO representative_locations VALUES ('rep',30,31,now(),10);`);
      await readCustomerRoadRoute(pool, "owner", "K-1"); expect(fetch).toHaveBeenCalledOnce();
      await expect(readCustomerRoadRoute(pool, "other", "K-1")).rejects.toMatchObject({ statusCode: 404 });
      for (const [column, invalid, valid] of [
        ["status", "'Delivered'", "'Representative On The Way'"],
        ["is_archived", "true", "false"], ["is_deleted", "true", "false"],
      ]) {
        await db.exec(`UPDATE orders SET ${column}=${invalid}`);
        await expect(readCustomerRoadRoute(pool, "owner", "K-1")).rejects.toMatchObject({ statusCode: 404 });
        await db.exec(`UPDATE orders SET ${column}=${valid}`);
      }
      await db.exec("UPDATE representative_locations SET updated_at=now()-interval '3 minutes'");
      await expect(readCustomerRoadRoute(pool, "owner", "K-1")).rejects.toMatchObject({ statusCode: 404 });
      await db.exec("UPDATE representative_locations SET updated_at=now(),accuracy_meters=150");
      await expect(readCustomerRoadRoute(pool, "owner", "K-1")).rejects.toMatchObject({ statusCode: 404 });
      expect(fetch).toHaveBeenCalledOnce();
    } finally { await db.close(); }
  });
});
