import { randomUUID } from "node:crypto";
import { prisma } from "@assessment/database";
import { beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";

async function resetApplication() {
  await prisma.notificationJob.deleteMany();
  await prisma.applicationStatusHistory.deleteMany();
  await prisma.loanApplication.deleteMany();
  await prisma.customer.deleteMany();

  await prisma.customer.create({
    data: {
      id: "customer-a",
      name: "Test Customer",
      email: "customer@example.test",
      phone: "+201111111111",
      applications: {
        create: {
          id: "application-a",
          status: "SUBMITTED",
          requestedAmountCents: 100_000_00,
          lastEventOccurredAt: new Date("2026-08-20T08:00:00.000Z"),
          history: {
            create: {
              id: randomUUID(),
              status: "SUBMITTED",
              sourceEventId: "initial-event",
              occurredAt: new Date("2026-08-20T08:00:00.000Z"),
            },
          },
        },
      },
    },
  });

  await prisma.customer.create({
    data: {
      id: "customer-b",
      name: "Other Customer",
      email: "other-customer@example.test",
      phone: "+201333333333",
      applications: {
        create: {
          id: "application-b",
          status: "SUBMITTED",
          requestedAmountCents: 50_000_00,
          lastEventOccurredAt: new Date("2026-08-20T08:00:00.000Z"),
          history: {
            create: {
              id: randomUUID(),
              status: "SUBMITTED",
              sourceEventId: "initial-event-b",
              occurredAt: new Date("2026-08-20T08:00:00.000Z"),
            },
          },
        },
      },
    },
  });
}

describe("application API", () => {
  beforeEach(resetApplication);

  it("returns an application with its history", async () => {
    const app = buildApp({ database: prisma, logger: false });
    const response = await app.inject({
      method: "GET",
      url: "/v1/applications/application-a",
      headers: { "x-customer-id": "customer-a" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: "application-a",
      status: "SUBMITTED",
      customer: { id: "customer-a" },
      history: [{ status: "SUBMITTED" }],
    });
    await app.close();
  });

  it("does not let a customer read another customer's application", async () => {
    const app = buildApp({ database: prisma, logger: false });

    const response = await app.inject({
      method: "GET",
      url: "/v1/applications/application-a",
      headers: { "x-customer-id": "customer-b" },
    });

    // Must be indistinguishable from "application does not exist": no 403,
    // no message revealing that application-a exists but belongs to
    // someone else.
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: "application_not_found",
      message: "application not found",
    });
    await app.close();
  });

  it("returns the same 404 shape for an application that truly does not exist", async () => {
    const app = buildApp({ database: prisma, logger: false });

    const response = await app.inject({
      method: "GET",
      url: "/v1/applications/does-not-exist",
      headers: { "x-customer-id": "customer-a" },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: "application_not_found",
      message: "application not found",
    });
    await app.close();
  });

  it("records a valid partner event and queues a notification", async () => {
    const app = buildApp({ database: prisma, logger: false });
    const response = await app.inject({
      method: "POST",
      url: "/v1/applications/application-a/status-events",
      payload: {
        eventId: "partner-event-1",
        status: "IN_REVIEW",
        occurredAt: "2026-08-20T09:00:00.000Z",
      },
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      outcome: "accepted",
      application: { status: "IN_REVIEW" },
    });
    await expect(
      prisma.applicationStatusHistory.count({
        where: { sourceEventId: "partner-event-1" },
      }),
    ).resolves.toBe(1);
    await expect(
      prisma.notificationJob.count({
        where: { sourceEventId: "partner-event-1" },
      }),
    ).resolves.toBe(1);
    await app.close();
  });

  it("rejects malformed partner events", async () => {
    const app = buildApp({ database: prisma, logger: false });
    const response = await app.inject({
      method: "POST",
      url: "/v1/applications/application-a/status-events",
      payload: { eventId: "", status: "UNKNOWN", occurredAt: "yesterday" },
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("treats a retried eventId as an idempotent no-op", async () => {
    const app = buildApp({ database: prisma, logger: false });
    const payload = {
      eventId: "partner-event-retry",
      status: "IN_REVIEW",
      occurredAt: "2026-08-20T09:00:00.000Z",
      reason: "Documents received",
    };

    const first = await app.inject({
      method: "POST",
      url: "/v1/applications/application-a/status-events",
      payload,
    });
    expect(first.statusCode).toBe(202);
    expect(first.json().outcome).toBe("accepted");

    const retry = await app.inject({
      method: "POST",
      url: "/v1/applications/application-a/status-events",
      payload,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().outcome).toBe("duplicate");
    expect(retry.json().application.status).toBe("IN_REVIEW");

    await expect(
      prisma.applicationStatusHistory.count({
        where: { sourceEventId: "partner-event-retry" },
      }),
    ).resolves.toBe(1);
    await expect(
      prisma.notificationJob.count({
        where: { sourceEventId: "partner-event-retry" },
      }),
    ).resolves.toBe(1);
    await app.close();
  });

  it("rejects a late-arriving event older than the last accepted event", async () => {
    const app = buildApp({ database: prisma, logger: false });

    const accepted = await app.inject({
      method: "POST",
      url: "/v1/applications/application-a/status-events",
      payload: {
        eventId: "partner-event-newer",
        status: "IN_REVIEW",
        occurredAt: "2026-08-20T10:00:00.000Z",
      },
    });
    expect(accepted.statusCode).toBe(202);

    const stale = await app.inject({
      method: "POST",
      url: "/v1/applications/application-a/status-events",
      payload: {
        eventId: "partner-event-older",
        status: "OFFERED",
        occurredAt: "2026-08-20T09:30:00.000Z",
      },
    });

    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe("stale_event");
    expect(stale.json().message).toBeDefined();

    const current = await app.inject({
      method: "GET",
      url: "/v1/applications/application-a",
      headers: { "x-customer-id": "customer-a" },
    });
    expect(current.json().status).toBe("IN_REVIEW");
    await expect(
      prisma.applicationStatusHistory.count({
        where: { sourceEventId: "partner-event-older" },
      }),
    ).resolves.toBe(0);
    await app.close();
  });

  it("rejects a status change that skips lifecycle states", async () => {
    const app = buildApp({ database: prisma, logger: false });

    const response = await app.inject({
      method: "POST",
      url: "/v1/applications/application-a/status-events",
      payload: {
        eventId: "partner-event-skip",
        status: "APPROVED",
        occurredAt: "2026-08-20T09:00:00.000Z",
      },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe("invalid_transition");
    expect(response.json().message).toBeDefined();
    await expect(
      prisma.loanApplication
        .findUniqueOrThrow({ where: { id: "application-a" } })
        .then((application) => application.status),
    ).resolves.toBe("SUBMITTED");
    await app.close();
  });

  it("rejects any further event once an application reaches a terminal state", async () => {
    const app = buildApp({ database: prisma, logger: false });

    // SUBMITTED cannot go straight to DECLINED under the lifecycle graph
    // (only IN_REVIEW or OFFERED can), so reach it the valid way first.
    const inReview = await app.inject({
      method: "POST",
      url: "/v1/applications/application-a/status-events",
      payload: {
        eventId: "partner-event-in-review",
        status: "IN_REVIEW",
        occurredAt: "2026-08-20T09:00:00.000Z",
      },
    });
    expect(inReview.statusCode).toBe(202);

    const declined = await app.inject({
      method: "POST",
      url: "/v1/applications/application-a/status-events",
      payload: {
        eventId: "partner-event-declined",
        status: "DECLINED",
        occurredAt: "2026-08-20T10:00:00.000Z",
      },
    });
    expect(declined.statusCode).toBe(202);

    const reopen = await app.inject({
      method: "POST",
      url: "/v1/applications/application-a/status-events",
      payload: {
        eventId: "partner-event-reopen",
        status: "IN_REVIEW",
        occurredAt: "2026-08-20T11:00:00.000Z",
      },
    });

    expect(reopen.statusCode).toBe(409);
    expect(reopen.json().error).toBe("invalid_transition");
    expect(reopen.json().message).toBeDefined();
    await app.close();
  });
});
