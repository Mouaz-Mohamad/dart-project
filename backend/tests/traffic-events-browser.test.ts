// DART CODE GUIDE | backend/tests/traffic-events-browser.test.ts
// الغرض: التأكد من تسجيل مشاهدات الصفحات والتفاعلات الفعلية من كل صفحات المتجر.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const analyticsEventsSource = readFileSync(
  new URL("../../Js/dart-analytics-events.js", import.meta.url),
  "utf8",
);

class FixtureElement {
  isConnected = true;
  constructor(private readonly matches: Record<string, unknown> = {}) {}
  closest(selector: string) { return this.matches[selector] || null; }
  getClientRects() { return [1]; }
}

describe("storefront analytics events", () => {
  it("records page views and only successful product, size-chart and review interactions", async () => {
    const listeners = new Map<string, (event: { target: FixtureElement }) => void>();
    const events: Array<{ eventType: string; detail: unknown }> = [];
    const modal = { dataset: {} as Record<string, string> };
    const panel = { hidden: false };
    const document = {
      addEventListener: (name: string, callback: (event: { target: FixtureElement }) => void) => listeners.set(name, callback),
      getElementById: (id: string) => id === "SectionModel" ? modal : id === "productSizeChartPanel" ? panel : null,
    };
    const window = {
      DartAnalytics: {
        track: vi.fn((eventType: string, detail: unknown = {}) => {
          events.push({ eventType, detail });
          return Promise.resolve();
        }),
      },
      DartStorefront: { open: vi.fn(async (_product: { code: string }) => true) },
    };
    runInNewContext(analyticsEventsSource, { window, document, Element: FixtureElement, Promise });
    expect(events.map(row => row.eventType)).toEqual(["page_view"]);

    await window.DartStorefront.open({ code: "MODEL-1" });
    expect(events.at(-1)).toEqual({
      eventType: "product_detail_view",
      detail: { modelId: "MODEL-1" },
    });

    listeners.get("click")?.({ target: new FixtureElement({ "#productSizeChartBtn": {} }) });
    expect(events.at(-1)).toEqual({
      eventType: "size_chart_open",
      detail: { modelId: "MODEL-1" },
    });

    const reviewCard = { isConnected: true, getClientRects: () => [1] };
    listeners.get("click")?.({ target: new FixtureElement({ ".review-card:not(#reviewTemplate)": reviewCard }) });
    expect(events.at(-1)?.eventType).toBe("review_card_click");

    expect(window.DartAnalytics.track).toHaveBeenCalledTimes(4);
  });

  it("loads the analytics event runtime on all ten requested storefront pages", () => {
    const pages = [
      "index.html",
      "products.html",
      "cart-checkout.html",
      "about.html",
      "Contact us.html",
      "track.html",
      "form-return.html",
      "search-serial.html",
      "profile.html",
      "policies.html",
    ];
    for (const page of pages) {
      const html = readFileSync(new URL(`../../${page}`, import.meta.url), "utf8");
      expect(html, page).toContain("dart-analytics-events.js?v=20261206-analytics-events-1");
      expect(html, page).toMatch(/dart-platform\.min\.js(?:\?[^"\s]*)?/);
    }
  });
});
