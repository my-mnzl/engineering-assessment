# Production design

How I'd evolve this from an exercise into a production system, and the
tradeoffs I'd postpone. This describes target design, not what's
implemented — the implementation is scoped in `ISSUES.md`.

## Trust boundaries

Three distinct boundaries, each needing different treatment:

1. **Partner -> API.** The partner is a trusted-but-fallible external
   system: it can retry, reorder, and (per the incident playbook of any
   real partner integration) occasionally send bad data. It should be
   authenticated (see below) but its *payloads* should never be trusted
   blindly — hence idempotency, ordering, and transition validation living
   in the service layer, not just "the partner promises to behave."
2. **Customer browser -> Web -> API.** The web app is a thin proxy today
   (`DEMO_CUSTOMER_ID` hardcoded). In production this becomes a real
   session boundary: the browser never sends a customer ID the API trusts
   at face value; the API derives identity from a verified session token.
3. **API -> Worker -> Provider.** Internal boundary, lower stakes than the
   other two, but still needs its own integrity guarantee (a queued
   notification is eventually delivered exactly-once-effectively, not
   silently dropped).

## Partner authentication

Today `POST /status-events` has none. I'd use **mutual TLS or a signed
HMAC on the request body** (partner-specific shared secret, timestamp +
nonce in the signature to prevent replay of the *HTTP request itself*,
distinct from event-level idempotency which handles replay of the
*business event*). I'd avoid a static bearer token alone — it doesn't
protect against a compromised intermediate proxy replaying old requests
verbatim. Whichever partner integration platform is actually in use
usually dictates this (many provide signed webhooks already).

## Idempotency and ordering

Implemented in this submission: idempotency via a duplicate check plus a
DB unique constraint `(applicationId, sourceEventId)` as a race-condition
backstop; ordering via rejecting any event not strictly newer than
`lastEventOccurredAt`, checked and written inside one transaction.

For production I'd extend this:

- **Idempotency key scope.** Right now uniqueness is per-application. If
  the partner's `eventId` is only unique per-partner (not globally), the
  constraint should be `(partnerId, sourceEventId)` with `applicationId`
  derived, not assumed — otherwise a colliding ID from a different
  application silently no-ops instead of erroring.
- **Ordering across restarts.** `lastEventOccurredAt` is a simple "high
  watermark." That's fine for out-of-order delivery within a single
  partner feed, but doesn't handle a partner correcting a past event
  (e.g., re-sending with a corrected `reason` for the same `occurredAt`).
  I'd add an explicit "amendment" event type in the contract rather than
  silently accepting same-timestamp corrections, since silently accepting
  them is indistinguishable from a bug.
- **Sequence numbers over timestamps**, if the partner can provide them.
  Wall-clock timestamps from an external system are a weaker ordering
  signal than a monotonic per-application sequence number, since clock
  skew or partner-side backfills can produce a technically-later
  `occurredAt` for a logically-earlier event. I'd push the partner
  integration to add one if at all possible; timestamp-based ordering
  is the fallback, not the ideal.

## Retries and dead letters (worker)

Scoped out of this submission's code changes (see `ISSUES.md` #6/#7), but
the design:

- **Don't mark `processedAt` on failure.** Instead: `attemptCount++`,
  `lastError`, and `nextAttemptAt = now + backoff(attemptCount)`
  (exponential with jitter, capped). `processedAt` is set only on success
  or after exhausting the retry budget (moved to a terminal `FAILED`
  state, not silently left "pending" forever).
- **Dead-letter queue.** After N attempts, flip the job to `DEAD_LETTERED`
  rather than continuing to retry indefinitely or silently dropping it.
  An operator-facing endpoint (or admin view) lists dead-lettered jobs and
  can replay one, which resets `attemptCount` and `nextAttemptAt` — this
  is explicitly required by `docs/DOMAIN.md`.
- **Row claiming for concurrent workers.** `docs/DOMAIN.md` says multiple
  workers may eventually run concurrently; the current poll query has no
  locking, so two workers can pick up and send the same job. Fix:
  `SELECT ... FOR UPDATE SKIP LOCKED` (Postgres) or an equivalent
  claim-with-lease pattern (`claimedBy`, `claimedUntil` columns, claimed
  atomically in one `UPDATE ... WHERE processedAt IS NULL AND (claimedUntil
  IS NULL OR claimedUntil < now) RETURNING *`). SQLite's single-writer
  lock incidentally prevents true concurrent claims today, which is part
  of why this bug hasn't caused visible problems in the exercise — it will
  the moment this moves to Postgres with multiple worker replicas.
- **Idempotency key on the provider call.** Already correctly threaded
  through (`idempotencyKey: job.sourceEventId`) — this is the right
  primitive for surviving "provider accepted, but we crashed before
  recording it," *provided* the real email/SMS provider actually honors
  idempotency keys (not all do; this needs verifying against whichever
  provider is chosen, and a fallback dedup strategy if not).

## Authorization

Implemented: DB-scoped ownership check (`WHERE id = ? AND customerId = ?`)
so a non-owned application is never loaded into application memory, and a
uniform 404 for both "doesn't exist" and "not yours."

For production: `x-customer-id` becomes a claim inside a verified session
token (JWT or opaque session ID resolved server-side), not a raw header a
client can set to any value. I'd also add:

- **Authorization tests as a first-class category**, not incidental
  coverage — i.e., a lint/CI rule (or at minimum a checklist item in code
  review) that every new customer-facing query is scoped by owner, so this
  class of bug can't reappear silently in a future endpoint.
- **Rate limiting per customer identity** on the read endpoint, since an
  IDOR-adjacent risk even after the fix is enumeration (trying many
  application IDs to see which 404 differently under load/timing — a
  timing side-channel). Out of scope to fully close in this design doc,
  but worth a constant-time-ish comparison note and rate limiting as
  mitigation.

## Sensitive data

- **PII minimization.** `ApplicationView` returns full email/phone today.
  I'd introduce a masked view (`a***@example.com`) for any endpoint that
  doesn't strictly need the full value, and keep the full value behind a
  narrower, audited endpoint/scope.
- **Encryption at rest** for PII columns (`email`, `phone`) — SQLite has
  no native column encryption; a real Postgres deployment would use
  pgcrypto or application-level encryption (KMS-backed) for these fields.
- **Money.** Already correctly modeled as integer minor units + ISO
  currency code — no changes needed, just noting this was already right
  and shouldn't regress.

## Auditability

- **History is already immutable and customer-visible** — good foundation.
  I'd add a separate, non-customer-visible **access log** (who read which
  application, when, from where) distinct from the business history, since
  "who looked at this loan" is itself sensitive operational evidence for a
  lender and shouldn't be conflated with the customer-facing status trail.
- **Outcome visibility on the partner side.** The `outcome: "accepted" |
  "duplicate"` field added in this submission is a start; production
  should also expose the rejection reason codes (`stale_event`,
  `invalid_transition`) in a partner-facing dashboard/log, not just an
  HTTP response the partner's system may or may not surface to a human.

## Observability

- **Structured, correlated logs.** Fastify's logger is already structured;
  I'd add a `partnerEventId`/`applicationId` correlation ID threaded
  through the API -> DB -> notification job -> worker -> provider call, so
  a single event's full lifecycle is traceable in one query across logs.
- **Metrics**: accepted/duplicate/stale/invalid-transition counts per
  partner (catches a partner integration regression fast — a sudden spike
  in `stale_event` usually means a partner-side clock or retry-storm bug,
  not a bug in this service); notification success/failure/dead-letter
  rate; worker queue depth and oldest-pending-job age (the single best
  leading indicator of a stuck worker).
- **Alerting** on dead-letter queue depth > 0 sustained, and on any 5xx
  from the status-event endpoint (should be near-zero; a 4xx from the new
  distinguishable error codes is expected/normal partner behavior, not an
  incident).

## Deployment, migrations, rollback

- **Migrations.** `prisma db push` (used in this exercise) is fine for a
  disposable dev/test SQLite file; production needs real
  `prisma migrate` with reviewed, versioned migration files, applied via
  CI/CD with a deploy gate, never applied ad hoc against a live database.
- **Backward-compatible migrations.** Given the API and worker deploy
  independently, schema changes need the standard expand/contract pattern
  (add nullable column -> deploy code that writes it -> backfill -> deploy
  code that requires it -> drop old column), not a single-step breaking
  change.
- **Rollback.** Because history rows are immutable and the write path is
  now transactional, rolling back a bad *code* deploy is safe (no
  half-written state to reconcile). Rolling back a bad *migration* is the
  harder case — hence expand/contract, and keeping destructive migrations
  (drops, renames) in a separate, later deploy from the additive one.
- **Environments.** SQLite-per-developer is fine locally; staging/prod
  should run Postgres to catch concurrency behavior (row locking, real
  MVCC) that SQLite's single-writer model masks — several of the
  concurrency notes above (#7 in `ISSUES.md`, worker row claiming) only
  become visible under Postgres-style concurrency.

## Tradeoffs I'd explicitly postpone

- **Exactly-once notification delivery.** True exactly-once is
  effectively impossible end-to-end (the provider's own delivery is at
  best at-least-once); I'd target *effectively-once* via the idempotency
  key and accept rare provider-side duplicates as a known, low-severity
  residual risk rather than over-engineering distributed consensus for an
  email.
- **Full event sourcing.** The history table already gives us an
  append-only audit trail, which covers most of what event sourcing would
  buy here. I would not go further to a full event-sourced/CQRS
  architecture unless a second consumer of the same event stream emerges
  — right now there's exactly one (the notification worker), so the
  complexity isn't justified yet.
- **Partner-side idempotency key format validation.** I'd start by
  trusting `eventId` as an opaque string (already validated for length by
  the zod schema) rather than imposing a stricter format, since that's a
  partner-integration negotiation, not something to guess at up front.

## Postscript: the ambiguous state diagram

`docs/DOMAIN.md`'s ASCII diagram is genuinely ambiguous about whether
`SUBMITTED -> DECLINED` is a direct, valid transition. I resolved it by
measuring exact character-column alignment of the branch markers against
the node labels above them (documented in the code comment in
`packages/contracts/src/index.ts`), which points to `IN_REVIEW ->
DECLINED` and `OFFERED -> DECLINED` as the two branches, with no direct
`SUBMITTED -> DECLINED` edge. In a real production handoff I would not
resolve this by character-counting an ASCII diagram — I'd ask the product
owner directly. I'm noting it here because a design doc that hides a
genuine ambiguity behind confident code is worse than one that surfaces
it.
