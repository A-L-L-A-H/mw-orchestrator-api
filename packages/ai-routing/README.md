# `@moonwitness/ai-routing`

Multi-provider routing for the local AI runtime. It answers the same
`generate({ prompt })` call as `@moonwitness/local-ai` and returns the same
result union, so a caller can swap one for the other without changing a line.

Routing adds four things the single-endpoint adapter does not have: ordered
provider selection, fallback across providers, a per-provider circuit breaker,
and a request/cost budget ledger. Everything is in-memory and per-process.

## Wire dialects

A provider is called the way it expects, not the way this repository happens to
serve its own runner. Two dialects exist:

| Dialect       | Path                   | Body                                    |
| ------------- | ---------------------- | --------------------------------------- |
| `openai`      | `/v1/chat/completions` | `{ messages: [{role,content}], model }` |
| `moonwitness` | `/v1/generate`         | `{ prompt, model }`                     |

`openai` is the default, because a hosted provider is the common case and a row
that wants this repository's own runner can say so explicitly. The dialect path
is resolved against the endpoint _origin_, so a catalog row storing
`/v1/generate` still reaches `/v1/chat/completions` for an OpenAI provider.

Each provider carries its own `apiKey`, so two accounts at the same vendor
coexist. The key is set as a `Bearer` header only when it is present, is never
written to telemetry, and is rejected at construction if it is empty or
contains a line break — an empty key produces `Bearer ` on the wire, which some
providers treat as anonymous and others as an opaque 401.

## Egress posture

The default egress mode is `loopback`, and it is the only mode that accepts
plain HTTP:

| Mode        | Scheme  | Host                                    |
| ----------- | ------- | --------------------------------------- |
| `loopback`  | `http`  | `localhost`, `127.0.0.1`, `::1` only    |
| `allowlist` | `https` | hosts listed in `allowedHosts`, exactly |

In both modes an endpoint carrying credentials, a query string, or a fragment
is rejected, and every request is issued with `redirect: 'error'` and an
`AbortSignal` timeout. `allowlist` exists for an explicitly reviewed remote
provider; it is never selected implicitly, and an empty `allowedHosts` is a
configuration error rather than an open door.

An allowlisted endpoint must also use the protocol default port and stay on the
root path. Naming a host approves an _origin_, not every endpoint that origin
happens to expose, so `https://api.example.test:8443/x` and
`https://api.example.test/evil` are both rejected even when the host matches.

## Persistence

This package holds no schema and no credentials. The provider catalog, the
`secret_ref` indirection, and the superadmin review flow live in
`@moonwitness/orm-ai-routing`; see [ADR 0005](../../docs/decisions/0005-ai-provider-catalog-and-egress.md)
for why prompts may leave the machine only through two independent, reviewed
gates.

## Configuration

```ts
const runtime = createRoutedRuntime({
  mode: 'routed',
  egress: 'loopback',
  strategy: 'priority', // priority | round_robin | cheapest
  timeoutMs: 15_000,
  maxAttempts: 3,
  providers: [
    { id: 'primary', endpoint: new URL('http://127.0.0.1:8090'), priority: 10 },
    { id: 'spare', endpoint: new URL('http://127.0.0.1:8091'), priority: 20 },
  ],
  breaker: { failureThreshold: 3, cooldownMs: 30_000 },
  budget: { maxRequests: 500, maxCost: 50 },
  onRoute: (event) => log.debug(event),
});
```

`costPerRequest` on a provider is an abstract unit used by the `cheapest`
strategy and by the budget ledger. This package does not price models.

## Deliberate limits

- The result union is inherited from `local-ai` and has exactly three
  `unavailable` reasons. Budget exhaustion and an open breaker therefore
  collapse to `provider_unreachable`; a distinct reason would be a contract
  change to `local-ai`, not something this package may invent.
- No persistence, no cross-process sharing, no background retry, no streaming,
  and no prompt compression. Prompt bytes are forwarded unchanged.
- Output stays untrusted suggestion text, exactly as `local-ai` defines it. It
  must never mutate canonical records or publish content.

## Observability

`generate()` returns only the contract result. Routing detail is out of band
through `onRoute` (one event per attempt) and `stats()` (per-provider requests,
failures, consecutive failures, breaker deadline, accumulated cost).

## Verification

`bun --filter @moonwitness/ai-routing build`, `typecheck`, and `test` cover
egress rejection, fallback ordering, timeout and malformed-payload mapping,
breaker opening and half-open recovery, budget enforcement, both selection
strategies, and event emission.
