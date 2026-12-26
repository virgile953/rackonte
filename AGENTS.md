# Contributor and coding-agent guide

This repository is a self-hosted infrastructure monitoring platform: a Bun/Hono
server, a React dashboard, and a standalone Go agent. It targets Bun >= 1.3,
Go >= 1.27, Node compatibility where needed, SQLite, and Docker.

## Workspace layout

- `apps/server` — HTTP/WebSocket application, domain services, workers.
- `apps/web` — React + Vite + TanStack Query/Router + shadcn/ui dashboard.
- `apps/agent` — Go agent (`internal/agent`, `internal/collectors`,
  `internal/speedtest`, `internal/protocol`).
- `packages/database` — Drizzle schema, migrations, SQLite initialization.
- `packages/protocol` — Zod wire contracts and runtime message constructors.
- `packages/shared` — constants, time/format/redaction helpers.
- `packages/provisioning` — cross-runtime provisioning action metadata.
- `scripts/` — development, verification, compatibility, benchmark tooling.
- `tests/` — Bun API/integration tests and Playwright e2e specs.

Do not introduce a second feature organization. New backend behavior belongs
to its owning domain under `apps/server/src/services/<domain>/`; HTTP route
modules stay thin and call services. Avoid circular runtime imports, frontend
imports of server/database code, and production imports of test helpers.

## Commands

```bash
bun install --frozen-lockfile
bun run setup          # first local setup; idempotent
bun run dev            # API + Vite development servers
bun run demo           # isolated synthetic installation
bun run build
bun run typecheck
bun run lint
bun run format
bun run test           # Bun unit/integration tests, excludes Playwright
bun run test:e2e       # Playwright
bun run test:protocol  # runtime TS -> Go and Go -> Zod contracts
bun run test:compatibility # compiled previous/current agent/server matrix
bun run test:docker    # build + container runtime smoke
bun run test:onboarding
bun run test:api-compat --baseline /path/to/worktree
bun run quality:check
bun run quality:report
bun run benchmark
bun run benchmark:soak
bun run check          # authoritative full verification
bun run check:full     # includes race detector and other deeper checks
```

`bun run check` is the expected pre-commit gate. Use `bun run check:full` for
changes touching protocol, lifecycle, concurrency, database, Docker, or agent
runtime behavior. Do not disable failing checks to make a change pass.

## Runtime and configuration

Environment configuration is parsed in `apps/server/src/config.ts`; `.env.example`
is the documented template. `bun run setup` generates local secrets and must
preserve existing values. Production requires real secrets and HTTPS unless
explicitly overridden for an isolated local test.

`OPERATING_MODE` selects `monitoring` (default), `managed` or `provisioning`.
New installations default to monitoring-only; management operations require
`managed` or `provisioning`, and install/update/rollback provisioning jobs
require `provisioning`. Legacy `PROVISIONING_ENABLED=true` maps to
`provisioning` when `OPERATING_MODE` is unset. Central authorization and
reason codes live in `apps/server/src/security/permissions.ts`; route policy is
canonical in `tests/route-policy.ts`. Sensitive mutations require a fresh session
(<24h), and `authentication.twoFactorRequiredForAdmins` can require enrolled
TOTP for administrators. See `docs/security-architecture.md`,
`docs/permissions.md`, `docs/secrets.md` and `docs/privacy.md`.

The dashboard listener serves the API and `/ws/dashboard`; the agent ingress
listener serves enrollment, `/ws/agent`, health, and ticket-gated speedtest
transfer. Agents always connect outbound. The privileged provisioner is a
separate process and must never run in demonstration mode.

## Database and migrations

SQLite is the source of truth. Migrations live in `packages/database/migrations`
and are applied with `bun run db:migrate`. Add a new migration for schema changes;
never edit or renumber an applied migration. Preserve existing data, machine
identities, enrollment credentials, and settings. `bun run db:generate` is for
development schema iteration, not for rewriting shipped history.

Use transactions for multi-row state transitions. Retention, rollups, backup,
and ingestion behavior are documented in `docs/benchmarks.md` and
`docs/architecture.md`; preserve their ordering and completeness semantics.

## API and protocol compatibility

Public HTTP paths, methods, response shapes, error codes, and auth requirements
are compatibility surfaces. `tests/route-policy.ts` is the canonical endpoint
inventory and authorization classification; every route needs an explicit policy.
New routes must update it and be covered by `tests/route-inventory.test.ts`.
Authorization belongs at the backend boundary, not only in the UI.

Agent protocol version 1 is a wire contract. Server outbound messages are built
with the constructors in `packages/protocol/src/server-messages.ts` and encoded
through `encodeServerMessage`; do not hand-write ad-hoc JSON frames. Go messages
are validated by the Zod schemas. `bun run test:protocol` is bidirectional and
`bun run test:compatibility` exercises compiled historical agents. Missing
capabilities must never grant permissions. Centralized agent configuration
uses the optional `monitoring_config.v1` capability and `monitoringConfig`
snapshots in `hello_ok`/`config` with `config_applied` acknowledgements; legacy
agents receive the legacy empty `config` object and keep local settings. See
`docs/agent-configuration.md` and update protocol fixtures/tests for changes.

## Centralized configuration guardrails

- Local agent configuration ownership is non-negotiable: identity, credentials, URL,
  TLS, paths and `localRestrictions` are never remotely editable. Every Go agent
  path that considers a cached or incoming managed snapshot must consult the same
  local ownership policy, including startup, reconnect and duplicate delivery.
- A locally disabled remote management policy keeps local monitoring active and
  never silently reactivates cached overlays; re-enabling requires an explicit
  server snapshot.
- Preview and apply must share one authoritative planner. Previews are short-lived,
  server-issued and state-bound; mutations require optimistic versions. Never trust
  client timestamps or treat omitted versions as concurrency control.
- Keep multi-machine writes inside one explicit SQLite transaction and publish only
  after commit. Equivalent saves, duplicate acks and synchronized reconnects should
  not create revisions, writes or events.
- Preserve dirty dashboard drafts across live query refreshes; show explicit
  conflicts with original/latest/draft context instead of resetting inputs.
- Prefer focused modules over replacement monoliths, use the architecture checks
  and complexity report, add browser workflow coverage for substantial admin
  features, and use `bun run benchmark:configuration` for configuration-specific
  performance claims. Keep expensive benchmarks/soak separate from `bun run check`.

## Release engineering and software updates

`version.json` owns independent server, agent, API, protocol, migration and release schema versions;
do not force an agent release for an unrelated frontend change or reset agent lineage. Preserve the
legacy agent manifest signature bytes (`JSON.stringify(manifest.releases)`) and use the versioned
signed release catalog envelope for new metadata. Release scripts/CI must never publish, push tags,
push commits or require production signing keys during Phase 8A/8B. Verify artifacts before
promotion, use atomic cache downloads and never delete operator-supplied, pinned, active rollout or
rollback artifacts. Software updates belongs under `apps/server/src/services/software-updates/` with
thin routes, additive migrations, centralized permissions/audit, demo guards and reuse of existing
`AgentReleaseService`/`RolloutService`/provisioning inventory. Update route policy and inventory for
every route. Keep docs `versioning.md`, `releases.md`, `release-engineering.md`,
`software-updates.md`, `update-sources.md`, `upgrading.md`, `rollback.md`, `release-signing.md`,
`docker.md`, `native-installation.md`, `configuration.md`, `permissions.md`, `architecture.md` and
`limitations.md` consistent with behavior. Release verification: `bun run test:release`,
`bun run release:dry-run`, `bun run release:verify`, `bun run release:rehearse`,
`bun run test:docker:upgrade`.

## Demonstration mode

`DEMO_MODE=true` runs against synthetic data. HTTP mutations are default-deny
with a narrow local-only allowlist in `apps/server/src/http/demo-mode.ts`.
Independently, every external side effect must call
`assertExternalExecutionAllowed` from `apps/server/src/services/execution.ts`
at its execution boundary (service, worker, WebSocket, or scheduler). New
features that can reach a machine, network, notification destination, SSH host,
or public probe need an execution guard and a demo test. Middleware alone is
not sufficient.

## Frontend ownership

- Feature code lives in `apps/web/src/features/<domain>/`; pages compose it.
- Shared presentational primitives stay in `components/ui`; layout in
  `components/layout`.
- Query keys and factories live in `apps/web/src/lib/api.ts`. Use them instead
  of raw string arrays. Invalidate only affected domains.
- WebSocket ownership lives in `hooks/use-live.tsx`; buffers are bounded and
  duplicate/out-of-order samples are handled there. Do not create a socket per
  component or per render.
- Preserve deep links, query parameters, chart preferences, tab state, and
  existing responsive behavior. Add tests for extracted pure validation and
  lifecycle logic.

## Sensitive operations

Provisioning, agent updates, remote operations, Wake-on-LAN, speedtests,
connectivity probes, notification delivery, enrollment, and synthetic monitors
are restricted operations. Preserve signing verification, host-key approval,
fresh-session requirements, allowed-host policy, and operation allowlists.
Never broaden an operation set as a side effect of refactoring.

Tests must use temporary databases, loopback listeners, synthetic fixtures, and
fake adapters. Do not contact real machines, send notifications, run public
speedtests, use production credentials, or deploy/publish artifacts.

## Documentation

Keep `docs/architecture.md`, `docs/agent-protocol.md`,
`docs/agent-compatibility.md`, `docs/benchmarks.md`, and `docs/development.md`
consistent with the code. Also maintain the security and operations docs when
behavior changes: `SECURITY.md`, `docs/security.md`,
`docs/security-architecture.md`, `docs/permissions.md`, `docs/secrets.md`,
`docs/privacy.md`, `docs/external-interactions.md`, `docs/machine-identity.md`,
`docs/release-signing.md`, `docs/backups.md`, `docs/deployment.md`,
`docs/limitations.md`, `docs/secrets.md` and `docs/dependencies.md`. Update
protocol docs when wire behavior changes and record benchmark methodology and
limitations rather than only headline numbers.
Complexity reports support review; they are not a target to game by splitting
files mechanically.

## Rackonte native updates

Keep installation control in the independent coordinator. Use the temporary process adapter in release:rehearse for lifecycle tests. Never invoke systemd against the development host. See docs/server-updates.md.

## Racky mascot

The canonical Racky SVG artwork lives in `apps/web/src/components/branding/racky/`; `Racky` is presentation-only and must not fetch monitoring data, open sockets, poll, evaluate health thresholds or perform operations. Application state mapping belongs in `use-racky-status.ts`/`resolveRackyStatus` using existing authorized DTOs. Preserve the raccoon silhouette, colors, proportions, server stability, layer ordering and calm incident behaviour. Keep continuous animation in CSS (no animation framework without measured justification), respect `prefers-reduced-motion` and local preferences, keep password privacy pose based only on focus/visibility booleans, and regenerate static assets with `bun run brand:generate`. The `/dev/racky` playground is development-only and must stay excluded from production builds. See `docs/frontend/racky.md`.
