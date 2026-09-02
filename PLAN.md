# Known limitations and next steps

## Verification I could not perform myself

I did this work in a sandboxed environment whose network allowlist blocks
`binaries.prisma.sh` (confirmed via `x-deny-reason: host_not_allowed`),
which is where Prisma downloads its query/schema-engine binaries. As a
result:

- `pnpm run setup` fails at `pnpm db:generate` in my environment, before a
  Prisma client is ever generated.
- I could not run `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm build`,
  or `pnpm check` myself, not even a bare `tsc --noEmit` against
  `apps/api`, because `@assessment/database` re-exports from a
  `../generated/client/client.js` path that was never produced.

**What I did instead:** wrote every change by close reading of the
existing code's exact patterns and types (Prisma model names, the
generated-client conventions already visible in `packages/database/src/
index.ts`, the existing test file's assertions and helper structure), and
reasoned through TypeScript's control-flow and generic-inference behavior
by hand for anything non-obvious — for example, I caught and fixed a real
bug in my first draft where the `$transaction` callback's string-literal
return values would have widened to `string` and failed to typecheck
against `RecordStatusEventOutcome`, by explicitly annotating the
callback's return type.

**What you need to do:** run `pnpm run setup && pnpm check` in an
environment with normal network access before trusting this submission.
I'm confident in the logic; I have not had a compiler or test runner
confirm it, and I'd rather say that plainly than claim a verification I
didn't actually get to perform. See `TOOLING.md` for the full account.

## Known limitations of what's implemented

- **`SUBMITTED -> DECLINED` reading.** I resolved the ambiguous ASCII
  diagram in `docs/DOMAIN.md` to mean this edge does *not* exist (decline
  only from `IN_REVIEW` or `OFFERED`). See the comment in
  `packages/contracts/src/index.ts` and the postscript in `DESIGN.md` for
  the reasoning. If that's wrong, it's a one-line fix to
  `APPLICATION_TRANSITIONS`.
- **Equal-timestamp events are treated as stale.** If a partner sends two
  events with the exact same `occurredAt` (a real tie, not a retry — different
  `eventId`s), the second is rejected as stale rather than accepted or
  specially handled. I chose this because "newest accepted business event"
  implies strictly newer; an exact tie has no principled way to order
  itself. Worth confirming with the partner integration's real behavior.
- **Same-status re-delivery with a new `eventId` is rejected as an invalid
  transition**, not treated as a harmless no-op. E.g. two genuinely
  different partner events both saying "still `IN_REVIEW`, updated reason"
  would both fail transition validation (no self-loop in the graph) even
  though they're not retries of the same event. I don't have evidence this
  is a real partner behavior, so I didn't special-case it, but it's worth
  asking about.
- **Idempotency scope is per-application** (`applicationId +
  sourceEventId`), not per-partner. If `eventId` is meant to be globally
  unique across all of a partner's applications, the current constraint is
  slightly looser than ideal (see `DESIGN.md`).
- **SQLite's single-writer lock is doing some of the concurrency-safety
  work for me.** The race-condition fallback in `recordStatusEvent` (catch
  `P2002`, treat as duplicate) is real defense-in-depth, but I have not
  been able to construct and run an actual concurrent-request test to
  exercise it, for the same environment reason above. It's logically sound
  but untested under real concurrency.

## Deferred work (see ISSUES.md for the reasoning)

1. Worker retry/backoff, dead-letter queue, and replay endpoint — the
   single highest-priority thing I'd pick up next.
2. Row-claiming for concurrent worker processes (`SELECT ... FOR UPDATE
   SKIP LOCKED` or a claim-lease pattern) — matters once this runs on
   Postgres with multiple worker replicas; masked today by SQLite.
3. Partner adapter authentication (HMAC-signed requests or mTLS).
4. PII masking on `ApplicationView` and a separate access-log audit trail.
5. Metrics/alerting as described in `DESIGN.md`.

## If I had another four hours

In order: (1) implement the worker retry/backoff + dead-letter design from
`DESIGN.md`, since it's the highest-severity remaining gap; (2) get this
running against Postgres locally (even just via Docker) specifically to
write a real concurrent-request test for the idempotency race path, since
SQLite can't exercise it meaningfully; (3) partner HMAC auth, since it's
the last major hole in the trust boundary this submission focused on.

## Verification results

`pnpm run setup` and `pnpm check` were run successfully on 2026-09-02 in a
Linux environment with Node v22.17.0, pnpm 9.15.4, Prisma 6.19.3, and network
access to `binaries.prisma.sh`.

- `pnpm run setup` installed dependencies, generated the Prisma client, pushed
  the dev schema, and seeded the database.
- `pnpm check` ran lint, typecheck, tests, and the web build with no errors.
- Test results: 3 test files passed, 17 tests passed (`app.test.ts` 9,
  `transitions.test.ts` 7, `process-notifications.test.ts` 1).
- No code changes were required; no design issues were flagged.
