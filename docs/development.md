# Development

This guide starts from a clean checkout and assumes no existing `node_modules`, `.env`, data
directory or production configuration.

## Requirements

- Bun 1.3 or newer (`bun --version`). Bun is the runtime, package manager and test runner.
- Go 1.27 or newer for agent work (`go version`). The agent is a standalone binary and does not
  use Bun at runtime.
- Node is only needed by Playwright tooling; Bun runs the tests.
- Optional: Docker for container verification, `iperf3` on a machine that will run speedtests.

The server and dashboard are developed on Linux. The Go agent targets Linux `amd64`/`arm64` and Windows `amd64`; native Windows tests run on Windows or via the VM 101 harness.

## First start

```bash
bun install --frozen-lockfile
bun run setup
bun run dev
```

`bun run setup`:

- verifies the Bun version and the repository layout;
- creates `.env` from `.env.example` when it does not exist;
- generates `BETTER_AUTH_SECRET`, `MACHINE_TOKEN_PEPPER` and `ENCRYPTION_KEY` with 48 random bytes
  when they are blank, and writes the file with mode `0600`;
- creates the data, backup, database-parent and agent-artifact directories;
- applies database migrations;
- creates the first administrator only when the user table is empty.

It never overwrites existing secrets, an existing database or an existing administrator, and it
refuses to initialize a configuration whose `NODE_ENV` is `production`. Running it repeatedly is
safe.

`bun run dev` starts the API on `http://127.0.0.1:3000` and Vite on `http://127.0.0.1:5173`.
Vite proxies `/api` and `/ws` to the API. The agent ingress listens on port 3001. The dashboard is
available at the Vite URL; the setup output also prints the administrator credentials created on a
fresh database.

If the dashboard shows `503` with a missing build message, run `bun run build:web` once. Vite is the
normal development path and does not need the built bundle.

## Demonstration mode

```bash
bun run demo
```

Demonstration mode is isolated from development data:

- it uses `.demo/` for its environment, database, backups and artifacts;
- it generates a separate administrator (`demo@example.com`) and separate secrets;
- it seeds five fictional machines with telemetry, services, containers, inventory, speedtest
  history, incidents and availability events;
- it runs a bounded live stream so charts and the machine list stay current;
- it disables remote operations, provisioning, notifications, rollouts, agent updates, latency
  refreshes and public speedtests server-side, and shows a banner in the UI.

Demonstration isolation is enforced at execution boundaries, not only by HTTP path rules. Agent
commands, SSH provisioning, machine operations, Wake-on-LAN, speedtest execution and probes,
synthetic monitor checks, notification delivery, enrollment, rollouts and the privileged
provisioning worker all check the demonstration flag immediately before doing work. The HTTP
middleware uses a default-deny list for mutations: authentication, preferences, incident and alert
bookkeeping, local inventory metadata, quotas and local backups remain available; an unclassified
new mutation is blocked until it is deliberately reviewed. See
[architecture.md](architecture.md#demonstration-execution-model).

`bun run demo --reset` removes only `.demo/` and starts a fresh instance. `--build` rebuilds the web
bundle first. `--prepare` creates the isolated environment and seeds data, then exits without
starting servers; the installation smoke test uses it. Demonstration mode is development-only and
must not be enabled on a production installation.

## Agent development

The agent is developed against a local server. Create a single-use enrollment token in
**Agent deployments → Manual** while signed in as an administrator, then:

```bash
cp agent.dev.example.json agent.dev.json
# Set enrollmentToken to the generated enr_... value.
bun run agent:dev
```

`agent:dev` runs `go run ./cmd/monitoring-agent --config ../../agent.dev.json` from `apps/agent`.
The agent writes its buffered state under `./data/agent-dev`, enrolls against the local server and
appears in the dashboard. Delete that directory to simulate a fresh installation.

Direct Go commands:

```bash
go -C apps/agent test ./...
go -C apps/agent test -race ./...
go -C apps/agent vet ./...
go -C apps/agent run ./cmd/monitoring-agent --config ../../agent.dev.json
```

`agent.dev.json` and `data/agent-dev/` are ignored by Git.

Agent builds are cross-compiled from any Linux host:

```bash
bun run agent:build
```

This writes `monitoring-agent-go-<version>-linux-amd64`, `-linux-arm64` and
`-windows-amd64.exe` plus `manifest.json` under `artifacts/agent/`. Locally built unsigned manifests are for development only; production requires
a signed manifest. See [agent-installation.md](agent-installation.md) and
[deployment.md](deployment.md#agent-artifacts-and-signing).

## Verification

Run the whole deterministic suite before opening a pull request:

```bash
bun run check
```

It runs, in order:

| Command                 | Responsibility                                                         |
| ----------------------- | ---------------------------------------------------------------------- |
| `bun run format:check`  | Biome formatting verification                                          |
| `bun run lint`          | Biome lint and import checks                                           |
| `bun run typecheck`     | `tsc --noEmit` for every workspace                                     |
| `bun run test`          | Bun unit and integration tests under `tests/` (excluding Playwright)   |
| `bun run go:fmt:check`  | `gofmt -l` for the Go agent                                            |
| `bun run go:vet`        | `go vet ./...`                                                         |
| `bun run test:go`       | Go unit and integration tests                                          |
| `bun run test:protocol` | Cross-language JSON contract tests (Go producer, TypeScript validator) |
| `bun run build`         | Production web and server bundles                                      |

Heavier checks:

```bash
bun run check:full
```

This adds `go test -race ./...` and the Playwright suite. Playwright starts its own server on port
4173 with a temporary database under `/tmp/monitoring-playwright`; it does not touch development or
production data.

Useful individual commands:

```bash
bun run lint:fix        # apply Biome fixes
bun run format          # rewrite formatting
bun run test tests/foo.test.ts
bun run test:e2e
bun run test:e2e tests/e2e/machines.spec.ts
```

Bun tests always load `tests/setup.ts`, which sets test-only secrets and log level. Tests create
temporary databases and directories through `tests/helpers.ts`; they never inherit the local
`DATABASE_PATH` for their fixtures.

## Database changes

The schema lives in `packages/database/src/schema/`; migrations are generated with Drizzle and
committed under `packages/database/migrations/`.

```bash
bun run db:generate   # generate SQL and journal metadata after a schema change
bun run db:migrate    # apply pending migrations to the configured database
```

Migrations run automatically at server startup. Never edit an applied migration. A schema change
must add a new migration and include a migration regression test when it affects existing rows.

## Project conventions

- TypeScript is strict; do not weaken compiler options or add unexplained `any`, non-null
  assertions or lint suppressions.
- New API routes are validated with Zod at the trust boundary. Database access belongs in a domain
  service or query module, not in a React component.
- Background work must have an owner, cancellation and a shutdown path.
- The Go agent is the only supported agent runtime. Do not add a second implementation.
- Update documentation when behavior, commands or configuration change.
- Keep changes reviewable and commit each coherent unit separately.
