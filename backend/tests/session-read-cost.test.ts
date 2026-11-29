import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdentityService } from "../src/modules/identity/identity.service.js";
import { hashSessionSecret } from "../src/security/session-token.js";

const pepper = "test-session-cost-pepper-with-at-least-32-characters", secret = "s".repeat(43);
function fixture() {
  const row = { session_id: randomUUID(), id: randomUUID(), family_id: randomUUID(),
    token_hash: hashSessionSecret(secret, pepper), csrf_token_hash: Buffer.alloc(32),
    expires_at: new Date(Date.now() + 86400000), revoked_at: null, replaced_by_session_id: null,
    user_session_version: 1, session_version: 1, status: "active", deleted_at: null,
    account_type: "customer", email: "test@example.test", email_verified_at: null,
    must_change_password: false, mfa_required: false, mfa_verified_at: null, needs_activity_touch: false };
  let failPermissions = false;
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("FROM sessions")) return { rows: [{ ...row }] };
    if (sql.includes("FROM permissions")) {
      if (failPermissions) throw new Error("offline");
      return { rows: [{ key: "profile.read_own" }] };
    }
    return { rows: [] };
  });
  const service = new IdentityService({ query } as unknown as Pool, {
    authPepper: pepper, sessionTtlDays: 30, emailOtpTtlMinutes: 10, mfaEncryptionKey: Buffer.alloc(32),
  });
  return { row, query, service, failPermissions: () => { failPermissions = true; }, recover: () => { failPermissions = false; } };
}
afterEach(() => { vi.useRealTimers(); });
describe("authenticated read cost without stale authorization", () => {
  it("reads validity for every request, coalesces permissions, and never sends a fresh activity UPDATE", async () => {
    const f = fixture();
    const results = await Promise.all(Array.from({ length: 12 }, () => f.service.authenticate(f.row.session_id, secret)));
    expect(results.every(row => row?.permissions.includes("profile.read_own"))).toBe(true);
    expect(f.query.mock.calls.filter(([sql]) => sql.includes("FROM sessions"))).toHaveLength(12);
    expect(f.query.mock.calls.filter(([sql]) => sql.includes("FROM permissions"))).toHaveLength(1);
    expect(f.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE sessions"))).toBe(false);
    results[0]!.permissions.length = 0;
    expect((await f.service.authenticate(f.row.session_id, secret))!.permissions).toEqual(["profile.read_own"]);
  });
  it("touches stale activity with a database-side guard against parallel writes", async () => {
    const f = fixture(); f.row.needs_activity_touch = true;
    await f.service.authenticate(f.row.session_id, secret);
    expect(f.query.mock.calls.find(([sql]) => sql.startsWith("UPDATE sessions"))?.[0]).toContain("AND last_seen_at < now() - interval '5 minutes'");
  });
  it("rejects logout, suspension, expiry, version mismatch and wrong secret even with warm permissions", async () => {
    for (const change of [
      (f: ReturnType<typeof fixture>) => { Object.assign(f.row, { revoked_at: new Date() }); },
      (f: ReturnType<typeof fixture>) => { f.row.status = "suspended"; },
      (f: ReturnType<typeof fixture>) => { f.row.expires_at = new Date(0); },
      (f: ReturnType<typeof fixture>) => { f.row.session_version++; },
    ]) {
      const f = fixture(); await f.service.authenticate(f.row.session_id, secret); change(f);
      expect(await f.service.authenticate(f.row.session_id, secret)).toBeNull();
    }
    const f = fixture(); await f.service.authenticate(f.row.session_id, secret);
    expect(await f.service.authenticate(f.row.session_id, "wrong")).toBeNull();
  });
  it("refreshes permissions for a newly validated version and after the TTL", async () => {
    vi.useFakeTimers(); const f = fixture(); await f.service.authenticate(f.row.session_id, secret);
    f.row.user_session_version = ++f.row.session_version;
    await f.service.authenticate(f.row.session_id, secret);
    vi.advanceTimersByTime(30001); await f.service.authenticate(f.row.session_id, secret);
    expect(f.query.mock.calls.filter(([sql]) => sql.includes("FROM permissions"))).toHaveLength(3);
  });
  it("does not cache failed permission reads", async () => {
    const f = fixture(); f.failPermissions();
    await expect(f.service.authenticate(f.row.session_id, secret)).rejects.toThrow("offline");
    f.recover(); expect(await f.service.authenticate(f.row.session_id, secret)).not.toBeNull();
  });
});
