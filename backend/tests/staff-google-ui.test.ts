import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync(new URL("../../Eye/dart-admin-auth.js", import.meta.url), "utf8");

function setup(enabled: boolean, error = "", signedIn = false) {
  function element() {
    const listeners: Record<string, (event?: unknown) => Promise<void>> = {};
    const message = { textContent: "", classList: { toggle: vi.fn() } };
    return {
      hidden: false, disabled: false, listeners,
      elements: { email: { value: "", focus: vi.fn() } },
      classList: { toggle: vi.fn() },
      querySelector: () => message,
      addEventListener: (name: string, fn: (event?: unknown) => Promise<void>) => { listeners[name] = fn; },
      message,
    };
  }
  const ids = Object.fromEntries([
    "dart-admin-auth", "dart-admin-email-form", "dart-admin-code-form", "dart-admin-google",
    "dart-admin-logout", "dart-admin-resend", "dart-admin-change-email",
  ].map(id => [id, element()]));
  const location = {
    origin: "http://localhost:4173", href: `http://localhost:4173/Eye/Dart%20Eye.html${error ? `?staff_google_error=${error}` : ""}`,
    assign: vi.fn(),
  };
  const history = { replaceState: vi.fn() };
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("/health/live")) return new Response(JSON.stringify({
      apiCompatibility: "dart-database-v1",
      capabilities: ["staff-email-access-v1", "dashboard-domain-state-v1", "bulk-domain-state-v1"],
    }));
    if (url.endsWith("/google/config")) return new Response(JSON.stringify({ enabled }));
    if (url.endsWith("/auth/me") && signedIn) return new Response(JSON.stringify({
      user: { id: "staff-test", accountType: "staff" }, permissions: ["orders.read"],
    }));
    return new Response(JSON.stringify({ error: { code: "AUTH_REQUIRED" } }), { status: 401 });
  });
  const window = { setTimeout, clearTimeout, dispatchEvent: vi.fn() };
  vm.runInNewContext(source, {
    window, location, history, URL, fetch,
    document: { getElementById: (id: string) => ids[id], cookie: "",
      body: { classList: { add: vi.fn(), remove: vi.fn() } } },
    localStorage: { getItem: () => null },
    CustomEvent: class { constructor(public type: string) {} },
  });
  return { ids, location, history, fetch, window };
}

async function flush() { for (let i = 0; i < 15; i++) await new Promise(resolve => setTimeout(resolve, 0)); }

describe("Dashboard Google sign-in UI", () => {
  it("checks server availability, shows loading and navigates to the Staff flow", async () => {
    const test = setup(true);
    await flush();
    const button = test.ids["dart-admin-google"]!;
    const click = button.listeners.click!();
    expect(button.disabled).toBe(true);
    await click;
    expect(test.location.assign).toHaveBeenCalledWith("http://localhost:4173/api/v1/admin/auth/google/start");
    expect(test.fetch.mock.calls.some(([url]) => url.endsWith("/google/config"))).toBe(true);
  });

  it("preserves email access and allows retry when Google is not configured", async () => {
    const test = setup(false);
    await flush();
    await test.ids["dart-admin-google"]!.listeners.click!();
    expect(test.location.assign).not.toHaveBeenCalled();
    expect(test.ids["dart-admin-google"]!.disabled).toBe(false);
    expect(test.ids["dart-admin-email-form"]!.hidden).toBe(false);
    expect(test.ids["dart-admin-email-form"]!.message.textContent).toContain("غير متاح");
  });

  it.each(["denied", "cancelled", "expired", "failed", "unavailable"])("shows the %s error and cleans the return URL", async (error) => {
    const test = setup(true, error);
    await flush();
    expect(test.ids["dart-admin-email-form"]!.message.textContent.length).toBeGreaterThan(10);
    expect(test.history.replaceState).toHaveBeenCalledWith(null, "", "/Eye/Dart%20Eye.html");
    expect(test.location.assign).not.toHaveBeenCalled();
  });

  it("unlocks an authenticated Staff session without showing the login form", async () => {
    const test = setup(true, "", true);
    await flush();
    expect(test.ids["dart-admin-auth"]!.hidden).toBe(true);
    expect(test.ids["dart-admin-logout"]!.hidden).toBe(false);
    expect(test.window.dispatchEvent).toHaveBeenCalled();
  });
});
