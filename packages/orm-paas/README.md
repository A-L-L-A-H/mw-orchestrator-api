# @moonwitness/orm-paas

Pluggable PaaS control-plane addon (`paas`) for MoonWitness.

Models:

- `paas.connector` (`paas_connectors`): Operator-configured PaaS endpoints (Coolify v4, Go `cloud-agent`, Dokploy, Portainer, custom) with fail-closed network scope and ADR 0005 credential references (`secret_ref` or `secret_vault_path`).
- `paas.workload` (`paas_workloads`): Synced PaaS resources (`server`, `project`, `application`, `service`, `database`) mapped optionally to tenant companies and protected by `protected_self`.
- `paas.action_log` (`paas_action_logs`): Immutable operator action audit trail keyed by idempotent `command_id`.
