# @moonwitness/cloud-contract

TypeScript conformance runner for M12 ISP infrastructure contracts.

It loads every local fixture under `contracts/conformance/`, selects the matching JSON Schema, validates with AJV 2020-12, and checks contract message shape in TypeScript. No network access is used.

> [!NOTE]
> AJV format assertions are disabled because the ACS fixture intentionally uses Go-template syntax (`{{.Model}}`) in `artifact_url_template`, which is not RFC 6570 uri-template. Structural JSON Schema keywords remain enforced, and explicit TypeScript shape checks cover required message structure.

## Scripts

- `bun run test` — Vitest suite (local fixture files only)
- `bun run typecheck` — strict TypeScript check
- `bun run build` — emit declarations
- `bun run conformance` — print the human-readable validation report

## Fixtures

- RADIUS: `contracts/conformance/radius/access_accept.json`
- ACS: `contracts/conformance/acs/bootstrap_inform.json`
- Telemetry: `contracts/conformance/telemetry/flow_enrichment.json`
