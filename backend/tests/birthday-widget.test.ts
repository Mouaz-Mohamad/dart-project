// DART CODE GUIDE | backend/tests/birthday-widget.test.ts
// الغرض: تغطية فلتر الميلاد والتواريخ الفارغة وحالة الرسائل دون اتصال بخدمات خارجية.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const file = readFileSync(new URL("../../src/dashboard/core/birthdays.js", import.meta.url), "utf8");
const source = file.slice(file.indexOf("function dartCairoCalendar"), file.indexOf("window.DartBirthdayWidget ="));
function widget(birthdays: string[], mode = "nearest", reference = "2026-11-30T19:00:00Z", queued = false) {
  const customers = birthdays.map((birthday, i) => ({ birthday, id: `id-${i}`, clientId: `DR-${i}`, clientName: `Customer ${i}` }));
  const nodes: Record<string, { innerHTML: string; textContent: string; value: string; disabled: boolean; dataset: Record<string, string>; addEventListener(): void; querySelectorAll(): never[] }> = {};
  for (const id of ["birthday-feed", "birthdayWindowLabel", "sendBdayBtn", "selectAllBirthdays", "birthdayViewFilter"]) {
    nodes[id] = { innerHTML: "", textContent: "", value: mode, disabled: false, dataset: {}, addEventListener() {}, querySelectorAll() { return []; } };
  }
  class Clock extends Date { constructor(value?: string | number) { super(value ?? reference); } }
  const context = runInNewContext(`${source}\n({ view: dartBirthdayView, render: renderBirthdayWidget })`, {
    Date: Clock, Intl, customersData: customers, dartIsActive: () => true, dartDateValue: () => null,
    dartEsc: (text: unknown) => String(text || ""), dartClientAgeLabel: () => "18", dartCurrentMonthlyOrders: () => 0,
    document: { getElementById: (id: string) => nodes[id] },
    window: { DartState: { read: () => queued ? [{ birthdayDate: "2026-11-30", clientId: "DR-0", outboxEventId: "outbox-1" }] : [] } },
  });
  return { ...context, nodes };
}

describe("birthday display independent of messaging", () => {
  it("defaults to today's group and retains queued customers after 8 PM Cairo", () => {
    const ui = widget(["2000-11-30", "2001-11-30", "2000-12-01"], "nearest", undefined, true);
    expect(ui.view().rows).toHaveLength(2);
    ui.render();
    expect(ui.nodes.birthdayWindowLabel?.textContent).toContain("2 عميل");
    expect(ui.nodes["birthday-feed"]?.innerHTML).toContain("Customer 0");
    expect(ui.nodes["birthday-feed"]?.innerHTML).toContain("الرسالة مجدولة");
    expect(ui.nodes["birthday-feed"]?.innerHTML).not.toContain("Customer 2");
  });
  it("finds the next date across New Year and shows all customers on that date", () => {
    const ui = widget(["2000-01-02", "2001-01-02", "2000-01-03"], "nearest", "2026-12-31T12:00:00Z");
    expect(ui.view()).toMatchObject({ key: "2027-01-02", days: 2 });
    expect(ui.view().rows).toHaveLength(2);
  });
  it("shows zero for Today while Nearest can still show a future birthday, with sending disabled", () => {
    const ui = widget(["2000-12-05"], "today");
    expect(ui.view("today").rows).toHaveLength(0);
    ui.render();
    expect(ui.nodes["birthday-feed"]?.innerHTML).toContain("مفيش أعياد ميلاد النهارده");
    ui.nodes.birthdayViewFilter!.value = "nearest";
    ui.render();
    expect(ui.nodes["birthday-feed"]?.innerHTML).toContain("موعد قادم");
    expect(ui.nodes.sendBdayBtn?.disabled).toBe(true);
  });
  it("uses Cairo midnight, ignores invalid dates and finds the next Feb 29", () => {
    const ui = widget(["2000-02-29", "2000-02-30", "", "2000-13-01"]);
    expect(ui.view()).toMatchObject({ key: "2028-02-29" });
    expect(ui.view().rows).toHaveLength(1);
    const midnight = widget(["2000-12-01"], "today", "2026-11-30T22:00:00Z");
    expect(midnight.view("today").rows).toHaveLength(1);
    expect(widget([]).view().rows).toHaveLength(0);
  });
});
