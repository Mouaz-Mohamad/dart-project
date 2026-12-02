import { describe, expect, it } from "vitest";
import { birthdayRewardProjection } from "../src/modules/commerce/commerce.rewards.js";

describe("birthday reward projection", () => {
  const birthdayDay = new Date("2026-12-02T10:00:00.000Z");

  it("projects a birthday reward from the customer's saved birthday without requiring a prior reward row", () => {
    const reward = birthdayRewardProjection("2008-12-02", "CUS-1", [], [], birthdayDay);
    expect(reward).toMatchObject({
      id: "BDAY-CUS-1-2026", customerId: "CUS-1", type: "Birthday",
      discountPercent: 30, status: "Active", startsAt: "2026-12-02", expiresAt: "2026-12-09",
    });
  });

  it("preserves the configured percentage and existing reward fields", () => {
    const reward = birthdayRewardProjection("2008-12-02", "CUS-1", [{
      id: "BDAY-CUS-1-2026", discountPercent: 15, status: "Active", customField: "kept",
    }], [], birthdayDay);
    expect(reward).toMatchObject({ discountPercent: 15, customField: "kept", status: "Active" });
  });

  it("does not project a reward already consumed in the authoritative usage ledger", () => {
    expect(birthdayRewardProjection("2008-12-02", "CUS-1", [], [
      { reward_record_id: "BDAY-CUS-1-2026", status: "Used" },
    ], birthdayDay)).toBeNull();
  });

  it("projects a reward as reserved when the usage ledger says it is reserved", () => {
    const reward = birthdayRewardProjection("2008-12-02", "CUS-1", [], [
      { reward_record_id: "BDAY-CUS-1-2026", status: "Reserved", order_code: "DART-123" },
    ], birthdayDay);
    expect(reward).toMatchObject({ status: "Reserved", orderId: "DART-123" });
  });

  it("does not project rewards outside the seven-day Cairo birthday window", () => {
    expect(birthdayRewardProjection("2008-12-02", "CUS-1", [], [], new Date("2026-12-10T10:00:00.000Z"))).toBeNull();
  });
});
