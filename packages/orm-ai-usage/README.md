# `@moonwitness/orm-ai-usage`

The append-only ledger for the routed AI runtime. One model, `ai.usage_event`, and no seed
rows, views, or menus. Usage is recorded by the runtime and read through the generic model
routes; an AI operations dashboard is deliberately out of scope.

## Why a ledger, and why append-only

A routed attempt can end in six ways, not three. `generated`, `timeout`,
`provider_unreachable`, and `invalid_response` come from a request that reached a provider;
`budget_exhausted` and `breaker_open` short-circuit before a socket is opened. Without the
last two, a tenant whose budget is exhausted looks identical to one with no traffic at all.

Rows cannot be updated or deleted: triggers installed in the add-on's `setup` reject both on
SQLite and PostgreSQL. A model hook would not survive a direct SQL session or a migration, and
a ledger that can be edited by the same code that writes it is not a ledger.

## What is stored — and what is not

No prompt text. `request_digest` is a SHA-256 of the prompt, shared from
`@moonwitness/ai-routing`, and is hidden from the model view. It is not a keyed MAC: there is
no secret in this package that would survive a database export, so a MAC would imply a
confidence the design does not have. Costs are integer units, not floats, so two machines
aggregate identically.

## The telemetry seam

`createUsageRecorder(db, { companyId })` returns `{ record, flush, pending }`. `record` is
synchronous and safe to call from the routing runtime's `onRoute` hook; writes are queued and
drained serially. A failed insert is reported through `onError` and never thrown — losing a
telemetry row is preferable to failing a request that already reached a provider.

`RouteEvent.requestDigest` exists because `onRoute` is installed when a runtime is built,
long before any prompt exists. Passing the digest on the event is race-free; capturing it in a
closure would cross concurrent requests.

`apps/api` wires the recorder only in `app.ts`. The global scope has no company row, so it is
skipped there.

## Verification

`bun --filter @moonwitness/orm-ai-usage test` covers the append-only triggers, tenant
isolation, aggregation, all six outcomes, digest stability, recorder error handling, and the
absence of credential-shaped columns.
