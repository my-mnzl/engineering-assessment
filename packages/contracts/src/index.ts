import { z } from "zod";

export const APPLICATION_STATUSES = [
  "SUBMITTED",
  "IN_REVIEW",
  "OFFERED",
  "APPROVED",
  "DECLINED",
  "DISBURSED",
] as const;

export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

/**
 * Base class for custom application errors with proper prototype chain setup
 */
export abstract class ApplicationError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code: string, statusCode: number) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.statusCode = statusCode;

    // Proper prototype chain setup for custom Error classes
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Error thrown when an application cannot be found in the database
 */
export class ApplicationNotFoundError extends ApplicationError {
  public readonly applicationId: string;

  constructor(applicationId: string) {
    super(
      `Application ${applicationId} was not found`,
      "APPLICATION_NOT_FOUND",
      404,
    );
    this.applicationId = applicationId;
  }
}

/**
 * Error thrown when an event is not newer than the most recently accepted event
 */
export class StaleEventError extends ApplicationError {
  public readonly applicationId: string;
  public readonly eventId: string;

  constructor(applicationId: string, eventId: string) {
    super(
      `Event ${eventId} for application ${applicationId} is not newer than the most recently accepted event`,
      "STALE_EVENT",
      409,
    );
    this.applicationId = applicationId;
    this.eventId = eventId;
  }
}

/**
 * Error thrown when an invalid status transition is attempted
 */
export class InvalidTransitionError extends ApplicationError {
  public readonly applicationId: string;
  public readonly fromStatus: ApplicationStatus;
  public readonly toStatus: ApplicationStatus;

  constructor(
    applicationId: string,
    from: ApplicationStatus,
    to: ApplicationStatus,
  ) {
    super(
      `Application ${applicationId} cannot transition from ${from} to ${to}`,
      "INVALID_TRANSITION",
      409,
    );
    this.applicationId = applicationId;
    this.fromStatus = from;
    this.toStatus = to;
  }
}

/**
 * Allowed one-hop transitions, derived from the lifecycle diagram in
 * docs/DOMAIN.md:
 *
 *   SUBMITTED -> IN_REVIEW -> OFFERED -> APPROVED -> DISBURSED
 *                           \-> DECLINED
 *                 \---------------------> DECLINED
 *
 * The two branches to DECLINED originate from OFFERED (short branch,
 * aligned under the arrow into OFFERED) and IN_REVIEW (long branch,
 * aligned under the "IN_REVIEW" label) -- confirmed by column position,
 * not a direct branch from SUBMITTED. DECLINED and DISBURSED are terminal
 * and have no outgoing transitions. This table is intentionally the single
 * source of truth so it can be corrected in one place if that reading of
 * the diagram is wrong.
 */
export const APPLICATION_TRANSITIONS: Readonly<
  Record<ApplicationStatus, readonly ApplicationStatus[]>
> = {
  SUBMITTED: ["IN_REVIEW"],
  IN_REVIEW: ["OFFERED", "DECLINED"],
  OFFERED: ["APPROVED", "DECLINED"],
  APPROVED: ["DISBURSED"],
  DECLINED: [],
  DISBURSED: [],
};

export const TERMINAL_STATUSES: ReadonlySet<ApplicationStatus> = new Set([
  "DECLINED",
  "DISBURSED",
]);

export function isValidTransition(
  from: ApplicationStatus,
  to: ApplicationStatus,
): boolean {
  return APPLICATION_TRANSITIONS[from].includes(to);
}

export const statusEventSchema = z.object({
  eventId: z.string().trim().min(1).max(100),
  status: z.enum(APPLICATION_STATUSES),
  occurredAt: z.string().datetime({ offset: true }),
  reason: z.string().trim().min(1).max(500).optional(),
});

export type StatusEventInput = z.infer<typeof statusEventSchema>;

export interface ApplicationView {
  id: string;
  status: ApplicationStatus;
  requestedAmountCents: number;
  currency: string;
  createdAt: string;
  updatedAt: string;
  customer: {
    id: string;
    name: string;
    email: string;
    phone: string;
  };
  history: Array<{
    id: string;
    status: ApplicationStatus;
    reason: string | null;
    occurredAt: string;
    recordedAt: string;
  }>;
}
