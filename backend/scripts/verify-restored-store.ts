import { resolve } from "node:path";
import { Pool } from "pg";
import { runMigrations } from "../src/database/migrate.js";
import { verifyRecoveredStore } from "../src/modules/monitoring/store-recovery-check.js";
import { verifiedRecoveryMigrationNames } from "./recovery-schema.js";

const connectionString = process.env.DART_RECOVERY_DATABASE_URL;
if (!connectionString) throw new Error("A local isolated recovery database is required");
const target = new URL(connectionString);
if (!["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) || !/(?:recovery|restore|drill|test)/i.test(target.pathname)) {
  throw new Error("Only a local isolated recovery database is permitted");
}
// Bring the isolated restored copy forward to the checked-out application schema.
// This is deliberately the only writable phase; the URL guard above forbids production.
const migrationPool = new Pool({ connectionString, max: 1, statement_timeout: 60000 });
try {
  await runMigrations(migrationPool, resolve(process.cwd(), "migrations"));
} finally {
  await migrationPool.end();
}

// Enforce read-only mode on every pooled connection used by application acceptance checks.
const pool = new Pool({ connectionString, max: 2, options: "-c default_transaction_read_only=on -c statement_timeout=60000" });
try {
  const migrations = await verifiedRecoveryMigrationNames(pool, resolve(process.cwd(), "migrations"));
  console.log(JSON.stringify({ recoveryApplicationAcceptance: await verifyRecoveredStore(pool, migrations) }));
} finally { await pool.end(); }
