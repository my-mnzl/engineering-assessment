# Issues and scope

This is a prioritized list of what I found reading the code against
`docs/DOMAIN.md`, followed by what I chose to fix and why.

## Prioritized findings

### 1. IDOR on `GET /v1/applications/:applicationId` (Critical)

The route only checked that an `x-customer-id` header was *present*, never
that it matched the application's owner:

```ts
const customerId = request.headers["x-customer-id"];
if (typeof customerId !== "string" || customerId.length === 0) {
  return reply.code(401).send({ error: "customer identity is required" });
}
const application = await getApplication(database, request.params.applicationId);
```

Any authenticated customer could read any other customer's loan
application, including contact details. `docs/DOMAIN.md` states this
explicitly as a requirement ("A customer may read only applications they
own") and the seed data conveniently ships two customers, so this was
trivial to both find and demonstrate. **Fixed.**

### 2. No idempotency on partner status events (Critical)

`recordStatusEvent` never checked whether `sourceEventId` had already been
applied. A retried delivery created a second history row and a second
notification job every time. `docs/DOMAIN.md` states a retried event
"should have exactly one effect on the application history and should
request at most one customer notification" — this was violated on every
retry. **Fixed**, with a DB-level unique constraint as a race-condition
safety net, not just an application-level check.

### 3. No protection against out-of-order/late events (Critical)

The status update was unconditional:

```ts
await database.loanApplication.update({
  where: { id: applicationId },
  data: { status: event.status, lastEventOccurredAt: new Date(event.occurredAt) },
});
```

A delayed event with an older `occurredAt` than the current state would
silently overwrite it — an application already `OFFERED` could be rewound
to `IN_REVIEW` by a straggling packet. `docs/DOMAIN.md` states current
state "must describe the newest accepted business event, not merely the
last HTTP request received." **Fixed.**

### 4. No lifecycle validation (High)

Nothing stopped an illegal transition (`DECLINED -> IN_REVIEW`, or
skipping straight from `SUBMITTED` to `APPROVED`). The status field was
only constrained to be *a* valid enum member, not a valid transition from
the current one. **Fixed**, using a transition graph derived from the
ASCII diagram in `docs/DOMAIN.md` (see the comment in
`packages/contracts/src/index.ts` for exactly how I read the diagram —
worth a second pair of eyes, since the diagram is genuinely ambiguous
about whether `SUBMITTED -> DECLINED` is a direct edge).

### 5. Non-atomic write path (High)

The status update, history insert, and notification job insert were three
independent `await` calls with no transaction. A crash or connection drop
between any of them left the application status, its audit history, and
its pending notification inconsistent with each other — e.g. status
updated but no history row, or a history row with no notification queued.
`docs/DOMAIN.md` calls these three writes "one logical change." **Fixed**
by wrapping the whole decision-and-write path in a single
`$transaction`.

### 6. Notification worker never retries a failed send (High, deferred)

```ts
} finally {
  await database.notificationJob.update({
    where: { id: job.id },
    data: { attemptCount: { increment: 1 }, lastError, processedAt: new Date() },
  });
}
```

`processedAt` is set in the `finally` block regardless of whether
`sendStatusUpdate` threw. A job that fails once is marked "done" and is
never retried, and there is no dead-letter/replay mechanism for an
operator to recover it. `docs/DOMAIN.md` requires "a bounded retry policy"
and that "an operator should be able to inspect and replay exhausted
work." Neither exists. **Deliberately left alone** — see "Scope" below.

### 7. No transactional outbox between the write path and the notification job (Medium, deferred)

Notification jobs are inserted in the same transaction as the status
change, which is correct for atomicity, but the worker polls the same
table with no concept of "claimed by this worker" (no `SELECT ... FOR
UPDATE`/row locking, no worker identity on the job). `docs/DOMAIN.md`
notes multiple worker processes may eventually run concurrently — as
written, two workers polling at once could both pick up and send the same
job. Related to #6; left alone for the same reason.

### 8. No authentication on the partner adapter (Medium, deferred, explicitly out of scope per the brief)

`POST /status-events` has no caller authentication at all — anyone who can
reach the port can post status events for any application. `docs/DOMAIN.md`
explicitly says this is expected in the exercise and that the production
design should address it, so I've addressed it only in `DESIGN.md`, not in
code.

### 9. Money/PII exposure and lack of auditability (Low for this exercise, real in production)

Customer email/phone are returned directly in `ApplicationView` with no
masking, and there's no audit log of *who* read an application, only
*what* the application's own history is. Fine for a synthetic-data
exercise; flagged for `DESIGN.md`.

## Scope I chose

**Fixed (this submission):** #1 IDOR, #2 idempotency, #3 stale/out-of-order
events, #4 invalid transitions, #5 non-atomic writes. I treated these as
one coherent slice — "can the partner event pipeline and the customer read
path be trusted" — because they're the two places this system talks to
parties outside its own control (an external partner that can retry and
reorder, and a caller-supplied customer identity), and a bug in either one
corrupts or exposes real financial data. All five happen to live in the
same two files (`application-service.ts`, `app.ts`), which kept the change
small enough to actually verify by reading it end to end within the
timebox.

**Deliberately left alone:** #6 and #7, worker retry/backoff and
concurrency safety. This is a real, high-severity gap — silently dropped
customer notifications are a genuine production incident — but it's a
separate trust boundary (internal reliability, not external data
integrity/access control) with its own separate fix (retry policy,
backoff, dead-letter queue, row claiming). Trying to do both properly in
four hours risked doing neither well; I picked the one where a bug means
"wrong data" over the one where a bug means "missing email." I would do
this one next given more time — a concrete design for it is in
`DESIGN.md`, and a scoped implementation plan is in `PLAN.md`.

**Also left alone:** partner authentication (#8, explicitly out of scope
per `docs/DOMAIN.md`), PII masking/auditability (#9, out of proportion to
a synthetic-data exercise). Both are addressed as design questions in
`DESIGN.md`.
