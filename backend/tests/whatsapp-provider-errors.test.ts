import { afterEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { OutboxService } from "../src/modules/outbox/outbox.service.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WhatsApp birthday provider diagnostics", () => {
  it("keeps Meta's structured 404 details and verifies the approved birthday image header", async () => {
    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [{ allowed: true }] }),
    } as unknown as Pool;
    const config = {
      whatsappAccessToken: "test-token",
      whatsappSendEnabled: true,
      whatsappOrderConfirmationEnabled: false,
      whatsappDispatchEnabled: false,
      whatsappDispatchTemplate: "",
      whatsappOrderConfirmationTemplate: "dart_order_confirmation",
      whatsappPostDeliveryTemplate: "",
      whatsappRestockTemplate: "",
      whatsappPhoneNumberId: "1234567890",
      whatsappGraphApiVersion: "v26.0",
      whatsappTemplateLanguage: "ar",
      outboxBatchSize: 5,
      mfaEncryptionKey: Buffer.alloc(32, 7),
    };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: {
        message: "Unsupported post request for the requested Graph object",
        type: "GraphMethodException",
        code: 100,
        error_subcode: 33,
      },
    }), { status: 404, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const service = new OutboxService(
      pool,
      config,
      null,
      null,
      () => new Date("2026-12-02T12:00:00.000Z"),
    );
    const publish = (service as unknown as {
      publishWhatsApp: (row: unknown, attemptId: string) => Promise<unknown>;
    }).publishWhatsApp;

    await expect(publish.call(service, {
      id: "birthday-event",
      aggregate_type: "customer",
      aggregate_id: "customer-1",
      event_type: "CUSTOMER_BIRTHDAY_MESSAGE",
      deduplication_key: "birthday:masked:2026-12-02",
      payload: {
        channel: "whatsapp",
        to: "201000000000",
        template: "birthday",
        birthdayDate: "2026-12-02",
        parameters: ["Customer", "15", "7"],
      },
      attempts: 0,
    }, "attempt-test")).rejects.toThrow(
      /WhatsApp Cloud API returned 404: code 100; subcode 33; GraphMethodException; Unsupported post request/,
    );

    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(request.body));
    expect(body.template).toMatchObject({
      name: "birthday",
      components: [{
        type: "header",
        parameters: [{
          type: "image",
          image: { link: "https://www.dartofficial.com/Photos/dart-birthday-reward.jpg" },
        }],
      }],
    });
  });
});
