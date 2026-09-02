import { randomUUID } from "node:crypto";
import {
  isValidTransition,
  type ApplicationStatus,
  type ApplicationView,
  type StatusEventInput,
} from "@assessment/contracts";
import { Prisma, type PrismaClient } from "@assessment/database";

export class ApplicationNotFoundError extends Error {
  constructor(applicationId: string) {
    super(`Application ${applicationId} was not found`);
    this.name = "ApplicationNotFoundError";
  }
}

export class StaleEventError extends Error {
  constructor(applicationId: string, eventId: string) {
    super(
      `Event ${eventId} for application ${applicationId} is not newer than the most recently accepted event`,
    );
    this.name = "StaleEventError";
  }
}

export class InvalidTransitionError extends Error {
  constructor(
    applicationId: string,
    from: ApplicationStatus,
    to: ApplicationStatus,
  ) {
    super(
      `Application ${applicationId} cannot transition from ${from} to ${to}`,
    );
    this.name = "InvalidTransitionError";
  }
}

/** Signals that a concurrent request recorded this eventId first. Only used
 * to unwind the transaction; never leaves recordStatusEvent. */
class RaceDuplicateSignal extends Error {}

export type RecordStatusEventOutcome = "accepted" | "duplicate";

export interface RecordStatusEventResult {
  application: ApplicationView;
  outcome: RecordStatusEventOutcome;
}

type ApplicationWithRelations = Prisma.LoanApplicationGetPayload<{
  include: { customer: true; history: true };
}>;

function toApplicationView(
  application: ApplicationWithRelations,
): ApplicationView {
  return {
    id: application.id,
    status: application.status as ApplicationStatus,
    requestedAmountCents: application.requestedAmountCents,
    currency: application.currency,
    createdAt: application.createdAt.toISOString(),
    updatedAt: application.updatedAt.toISOString(),
    customer: {
      id: application.customer.id,
      name: application.customer.name,
      email: application.customer.email,
      phone: application.customer.phone,
    },
    history: application.history.map((entry) => ({
      id: entry.id,
      status: entry.status as ApplicationStatus,
      reason: entry.reason,
      occurredAt: entry.occurredAt.toISOString(),
      recordedAt: entry.recordedAt.toISOString(),
    })),
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

/**
 * Fetches an application without regard to ownership. Only for internal,
 * server-side use (e.g. re-reading state right after a trusted write). The
 * customer-facing HTTP route must use getApplicationForCustomer instead.
 */
export async function getApplication(
  database: PrismaClient,
  applicationId: string,
): Promise<ApplicationView | null> {
  const application = await database.loanApplication.findUnique({
    where: { id: applicationId },
    include: {
      customer: true,
      history: { orderBy: { occurredAt: "desc" } },
    },
  });

  return application ? toApplicationView(application) : null;
}

/**
 * Fetches an application scoped to a specific owning customer. Ownership is
 * enforced in the query itself (not a post-fetch check) so another
 * customer's data is never loaded into memory in the first place. Returns
 * null both when the application does not exist and when it exists but is
 * owned by someone else, so callers cannot distinguish the two cases -- per
 * docs/DOMAIN.md, the API must not disclose whether an inaccessible
 * application exists.
 */
export async function getApplicationForCustomer(
  database: PrismaClient,
  applicationId: string,
  customerId: string,
): Promise<ApplicationView | null> {
  const application = await database.loanApplication.findFirst({
    where: { id: applicationId, customerId },
    include: {
      customer: true,
      history: { orderBy: { occurredAt: "desc" } },
    },
  });

  return application ? toApplicationView(application) : null;
}

/**
 * Applies a partner status event, or reports that it was already applied.
 *
 * Guarantees, per docs/DOMAIN.md:
 * - a retried eventId has exactly one effect on history and queues at most
 *   one notification (idempotency, enforced both by an existence check and
 *   a unique DB constraint as a race-condition fallback);
 * - an event older than (or equal to) the most recently accepted event is
 *   rejected as stale, so current state always reflects the newest
 *   accepted business event rather than the last HTTP request received;
 * - only transitions allowed by the application lifecycle are accepted;
 * - the status update, history row, and notification job are one atomic
 *   database transaction.
 */
export async function recordStatusEvent(
  database: PrismaClient,
  applicationId: string,
  event: StatusEventInput,
): Promise<RecordStatusEventResult> {
  let outcome: RecordStatusEventOutcome;

  try {
    outcome = await database.$transaction(async (tx): Promise<RecordStatusEventOutcome> => {
      const application = await tx.loanApplication.findUnique({
        where: { id: applicationId },
      });

      if (!application) throw new ApplicationNotFoundError(applicationId);

      const existingForEvent = await tx.applicationStatusHistory.findFirst({
        where: { applicationId, sourceEventId: event.eventId },
      });

      if (existingForEvent) {
        return "duplicate";
      }

      const currentStatus = application.status as ApplicationStatus;
      const incomingOccurredAt = new Date(event.occurredAt);

      if (
        application.lastEventOccurredAt &&
        incomingOccurredAt <= application.lastEventOccurredAt
      ) {
        throw new StaleEventError(applicationId, event.eventId);
      }

      if (!isValidTransition(currentStatus, event.status)) {
        throw new InvalidTransitionError(
          applicationId,
          currentStatus,
          event.status,
        );
      }

      await tx.loanApplication.update({
        where: { id: applicationId },
        data: {
          status: event.status,
          lastEventOccurredAt: incomingOccurredAt,
        },
      });

      try {
        await tx.applicationStatusHistory.create({
          data: {
            id: randomUUID(),
            applicationId,
            status: event.status,
            reason: event.reason,
            sourceEventId: event.eventId,
            occurredAt: incomingOccurredAt,
          },
        });

        await tx.notificationJob.create({
          data: {
            id: randomUUID(),
            applicationId,
            sourceEventId: event.eventId,
            type: "APPLICATION_STATUS_CHANGED",
            payload: JSON.stringify({
              status: event.status,
              reason: event.reason ?? null,
            }),
          },
        });
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          // A concurrent request recorded this eventId between our
          // existence check and this insert. Abort so the partial
          // loanApplication.update above is rolled back too, and report
          // it as a duplicate from a fresh read after the rollback.
          throw new RaceDuplicateSignal();
        }
        throw error;
      }

      return "accepted";
    });
  } catch (error) {
    if (error instanceof RaceDuplicateSignal) {
      outcome = "duplicate";
    } else {
      throw error;
    }
  }

  const updated = await getApplication(database, applicationId);
  if (!updated) throw new ApplicationNotFoundError(applicationId);
  return { application: updated, outcome };
}
