# Tooling

MNZL's assessment invitation states that AI tool use is expected, not
penalized, so this is a plain account of what I used and how, per that
invitation.

## What I used

**Claude (Anthropic)**, working in an agentic sandbox with file read/write
and bash access to a cloned copy of this repository, plus web search. No
other AI coding tool or model was used for this submission.

## How I used it

1. **Read before writing.** Before touching any code, I read the full
   repository: `docs/DOMAIN.md`, both route handlers, the service layer,
   the Prisma schema, the seed data, the existing test files, the worker,
   and the web app. This wasn't a summarization pass — I was specifically
   looking for the gap between what `docs/DOMAIN.md` promises ("an
   accepted logical event should have exactly one effect," "a customer may
   read only applications they own," etc.) and what the code actually
   does, line by line.

2. **Precise resolution of the ambiguous state diagram**, rather than
   guessing. `docs/DOMAIN.md`'s ASCII lifecycle diagram has two branches to
   `DECLINED` whose source nodes aren't obvious from casual reading. I
   wrote a small Python script (via the sandbox's bash tool) to measure
   the exact character-column position of each branch marker against the
   node labels in the line above, rather than eyeballing it — this is
   documented in the code comment in `packages/contracts/src/index.ts`
   and in `DESIGN.md`'s postscript, including the caveat that in a real
   handoff I'd ask the product owner rather than resolve this by
   character-counting.

3. **Hand-verification of TypeScript behavior I could not compile-check.**
   My sandbox's network allowlist blocks Prisma's engine-binary download
   host, so `pnpm run setup` never completed and no Prisma client was ever
   generated — meaning I had no working `tsc`, `vitest`, or `eslint`
   against this codebase at any point (details and the exact error in
   `PLAN.md`). Concretely, this means I:
   - Traced every Prisma model/field name against the actual
     `schema.prisma` and the exact usage already present in the existing,
     presumably-working test file, rather than assuming API shapes.
   - Reasoned through TypeScript's return-type inference for the Prisma
     `$transaction` callback by hand, and caught a real bug in my own
     first draft this way: returning bare string literals (`"accepted"`,
     `"duplicate"`) from a callback whose return type is inferred (not
     contextually typed by the generic `$transaction<R>` signature) would
     widen them to `string`, which would then fail to typecheck against
     the narrower `RecordStatusEventOutcome` union at the assignment site.
     I fixed it by explicitly annotating the callback's return type as
     `Promise<RecordStatusEventOutcome>`. I mention this not to claim
     credit for finding my own bug, but because it's a concrete example of
     the kind of error that's easy to introduce and easy to miss without a
     compiler in the loop, and I want you to know exactly how much manual
     scrutiny substituted for tooling here.
   - Checked `isolatedModules`/type-only-import correctness by hand against
     `tsconfig.base.json`'s actual settings (I read the real config rather
     than assuming defaults).

4. **Test-writing followed the same discipline.** Every new test case's
   inputs were checked by hand against the transition graph I'd just
   defined, before writing the assertion — and this caught a real bug: my
   first draft of the "terminal state" test tried to go directly from
   `SUBMITTED` to `DECLINED`, which is invalid under my own transition
   graph, so the test would have failed for the wrong reason (rejected at
   the first request, not the second). I caught this by re-deriving the
   allowed edges from the graph and checking every test's sequence of
   status changes against it individually, and fixed the test to go
   through `IN_REVIEW` first.

## What I did not use AI for

Judgment calls on scope (`ISSUES.md`'s prioritization, what to defer) were
mine, made after Claude laid out the tradeoffs; I asked for and received
that framing before deciding. The final call to proceed on the "API
ingestion correctness" slice rather than "worker reliability" was mine.

## What you should independently verify

Everything. Specifically, in priority order:

1. `pnpm run setup && pnpm check` end to end — this has not been run by
   anyone (human or AI) against this exact diff. This is the single most
   important thing to do before trusting this submission.
2. The state-diagram reading in `packages/contracts/src/index.ts` — I'm
   confident in the character-column measurement, less confident that
   measurement is what the diagram's author actually intended.
3. The new test assertions in `apps/api/src/__tests__/app.test.ts` and
   `apps/api/src/__tests__/transitions.test.ts` — read them as claims
   about behavior, not just as passing/failing checks, since I could not
   confirm they pass.
