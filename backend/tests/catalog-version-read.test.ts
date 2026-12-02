import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { expect, it } from "vitest";
import { CatalogService } from "../src/modules/catalog/catalog.service.js";

it("probes versions with one SELECT and reports clock-driven expiry without writing or opening a transaction", async () => {
  const db = new PGlite(), queries: string[] = [];
  try {
    await db.exec(`CREATE TABLE domain_state_versions(domain text, version bigint);
      INSERT INTO domain_state_versions VALUES ('catalog_inventory',7);
      CREATE TABLE inventory_items(status text, reservation_until timestamptz);
      INSERT INTO inventory_items VALUES ('Cart Reserved',now()+interval '1 hour');`);
    const pool = { query: async (sql: string) => { queries.push(sql); return db.query(sql); } } as unknown as Pool;
    const service = new CatalogService(pool);
    expect(await service.version(true)).toEqual({ version: 7, reservationsDue: false });
    expect(queries).toHaveLength(1);
    await db.exec("UPDATE inventory_items SET reservation_until=now()-interval '1 second'");
    expect(await service.version(true)).toEqual({ version: 7, reservationsDue: true });
    expect(await service.version()).toBe(7);
    expect(queries.every(sql => sql.trim().startsWith("SELECT"))).toBe(true);
    expect((await db.query("SELECT status FROM inventory_items")).rows[0]).toEqual({ status: "Cart Reserved" });
  } finally { await db.close(); }
}, 15000);
