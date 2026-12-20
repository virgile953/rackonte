# Docker Compose installation

The container image builds from source in this repository. The project does not publish an image to
a registry as part of this repository, so no registry account is required.

## What the image contains

- The compiled Bun server (`apps/server/dist`) and dashboard (`apps/web/dist`).
- The Drizzle migrations, read at startup.
- No source checkout, tests, documentation, `.env` file or signing key.
- A non-root user (`monitoring`, UID 10001) and a persistent volume at `/var/lib/monitoring`.
- A health check against `/api/v1/health`.
- Two listeners: dashboard/API on `3000` and agent ingress on `3001`.

The image is defined in [`deploy/docker/Dockerfile`](../deploy/docker/Dockerfile) and the Compose
file in [`deploy/docker/compose.yaml`](../deploy/docker/compose.yaml).

## Quick evaluation (HTTP, local only)

```bash
cd deploy/docker
cp ../../.env.production.example ../../.env
```

Edit `../../.env`:

```dotenv
APP_URL=http://127.0.0.1:3000
AGENT_PUBLIC_URL=http://127.0.0.1:3001
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=<at least 12 characters>
ALLOW_INSECURE_HTTP=true
DASHBOARD_PUBLIC=false
```

Generate the three secrets; each must be independent:

```bash
openssl rand -base64 48   # BETTER_AUTH_SECRET
openssl rand -base64 48   # MACHINE_TOKEN_PEPPER
openssl rand -base64 48   # ENCRYPTION_KEY
```

Then build and start:

```bash
cd deploy/docker
docker compose up -d --build app
docker compose ps
curl -fsS http://127.0.0.1:3000/api/v1/health
```

Open <http://127.0.0.1:3000> and sign in with the administrator values. The first administrator is
created only while the user table is empty. Change the password and enable TOTP after signing in.

`ALLOW_INSECURE_HTTP=true` exists for this direct HTTP evaluation only. Production installations
should terminate TLS and use an `https://` `APP_URL`.

## Production

1. Point `APP_URL` at the public dashboard origin and `AGENT_PUBLIC_URL` at the agent origin.
2. Keep `APP_BIND_HOST` and `AGENT_BIND_HOST` at `0.0.0.0`; the Compose file already sets them.
   These are container-internal bind addresses, not public URLs.
3. Publish the ports only to a trusted interface. The default Compose file binds both to
   `127.0.0.1`, so a reverse proxy on the host (Caddy or Traefik) can forward to them without
   exposing Bun directly.
4. Remove `ALLOW_INSECURE_HTTP` or set it to `false`.
5. Set `DASHBOARD_PUBLIC=true` only when the dashboard is intentionally reachable from non-private
   addresses through the authenticated proxy.
6. Use the examples in [`deploy/caddy`](../deploy/caddy) or [`deploy/traefik`](../deploy/traefik).
   The dashboard and agent ingress should use separate hostnames or ports.

If agents connect from other machines, publish the agent listener on an interface those machines
can reach, or proxy it through the TLS terminator. Never expose the dashboard listener without
authentication simply to make agent enrollment work.

## Data and persistence

| Container path                          | Purpose                                   |
| --------------------------------------- | ----------------------------------------- |
| `/var/lib/monitoring/monitoring.sqlite` | SQLite database (WAL mode)                |
| `/var/lib/monitoring/backups`           | Verified local backups                    |
| `/opt/monitoring/artifacts/agent`       | Agent binaries and signed `manifest.json` |

The Compose file uses the named volume `monitoring-data` for `/var/lib/monitoring`. Agent artifacts
are bind-mounted read-only from `../../artifacts/agent`; build them with `bun run agent:build` on the
host before enrolling machines. The container does not need Docker socket access.

Back up the volume or use the application's backup directory. A backup made inside the container is
written under the mounted volume and therefore survives container replacement.

## Optional SSH provisioning worker

The worker is a separate process and container. Management and provisioning are disabled by default
in `OPERATING_MODE=monitoring`. The worker shares the same `../../.env` operating mode as the app:
set `OPERATING_MODE=managed` for allowlisted SSH operations, or `OPERATING_MODE=provisioning` to also
enable agent installs, updates and rollbacks. The Compose profile name is retained for compatibility.

```bash
export PROVISIONING_KEY_DIR=/etc/monitoring/ssh-keys
docker compose --profile provisioning up -d provisioner
```

The worker uses the same database volume, mounts the key directory writable for the provisioner
container only (the app container does not mount it), publishes no ports and drops all capabilities.
`/etc/monitoring/ssh-keys` must be writable by the provisioner container user so SSH keys can be
generated or uploaded from Deployments → SSH provisioning; manual deployment-only drop-in key files
remain supported. The app writes browser-uploaded key material only to the shared data volume's
`/var/lib/monitoring/key-inbox` handoff directory, which the worker consumes and deletes. Never mount
a personal SSH key. Also set in `.env`:

```dotenv
OPERATING_MODE=provisioning
PROVISIONING_ALLOWED_HOSTS=server1.example.com
PROVISIONING_TAILSCALE_DISCOVERY=false
PROVISIONING_ARTIFACTS_DIR=/opt/monitoring/artifacts/agent
```

Legacy `PROVISIONING_ENABLED=true` without `OPERATING_MODE` maps to `provisioning` in both
containers. Approve the observed SSH host key in the UI before starting a job. An ordinary
monitoring install should stay in `monitoring` mode and skip this profile.

## Upgrades

```bash
docker compose build app
docker compose up -d app
docker compose logs --tail=100 app
curl -fsS http://127.0.0.1:3000/api/v1/ready
```

Migrations run automatically on startup. Back up first and never downgrade across a migration that
has already been applied. Recreate the provisioner with the same image tag when it is enabled.

## Verification without a registry

From the repository root:

```bash
docker build -f deploy/docker/Dockerfile -t monitoring:local .
docker run --rm -p 3399:3000 -e NODE_ENV=production \
  -e APP_URL=http://127.0.0.1:3399 \
  -e ALLOW_INSECURE_HTTP=true \
  -e BETTER_AUTH_SECRET="$(openssl rand -base64 48)" \
  -e MACHINE_TOKEN_PEPPER="$(openssl rand -base64 48)" \
  -e ENCRYPTION_KEY="$(openssl rand -base64 48)" \
  monitoring:local
```

Then check `http://127.0.0.1:3399/api/v1/health`. This is a local smoke test, not a publication
step. Container publication and release automation belong to a later phase.

## Automated runtime smoke test

The repository also contains an isolated runtime test that builds the image, creates a temporary
volume, starts the container on a loopback port with generated secrets, and verifies:

- clean startup and migration/bootstrapping;
- health and readiness endpoints;
- dashboard delivery;
- administrator sign-in;
- a local persistence write;
- provisioning remaining disabled;
- graceful shutdown;
- data surviving restart and container recreation with the same volume;
- cleanup of the container, volume and smoke image.

Run it from the repository root:

```bash
bun run test:docker
```

Reuse an already-built image, for example in CI:

```bash
bun run test:docker -- --skip-build --image=monitoring:ci
```

The test never publishes images and never contacts monitored machines. It requires a working local
Docker daemon. CI runs it in the container job after the normal image build.

## Production distribution images and Compose template

Local development still uses `deploy/docker/compose.yaml` with `monitoring:local` and the local build
context. Production distribution uses prebuilt versioned images and
`deploy/docker/compose.production.yaml`; it requires no source checkout, Bun, Go or frontend build on
the operator host. Official releases publish to `ghcr.io/virgile953/rackonte` once GitHub release
activation is complete; no production image is claimed to exist before that. Pin `MONITORING_IMAGE`
and `MONITORING_VERSION` in the environment (use `ghcr.io/virgile953/rackonte` or a private mirror):

```bash
export MONITORING_IMAGE="<registry-or-local-image>"
export MONITORING_VERSION="<version>"
docker compose -f deploy/docker/compose.production.yaml pull
docker compose -f deploy/docker/compose.production.yaml up -d
```

The production template persists SQLite data, backups and the verified artifact cache in named
volumes, mounts operator-supplied signed artifacts read-only at `/opt/monitoring/artifacts/agent`,
keeps the shell-independent runtime artifacts cache writable only for the app (read-only for the
optional provisioner), supports operating modes and optional `provisioning`/`backup` profiles using
the same versioned image with explicit commands, and never mounts `/var/run/docker.sock` or requires
privileged mode. Set `INSTALLATION_METHOD=docker-compose` for installation-specific guidance.

The image is built for `linux/amd64` and `linux/arm64` with OCI labels (title, version, revision,
created, source, license only when determined) and uses the pinned reviewed base image digest by
default (`oven/bun:1.4-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b`).
Cross-compilation is not a runtime test: architecture-specific runtime verification is separate
(CI builds multi-arch without publishing; local `test:docker`/`test:docker:upgrade` exercise the
container runtime on the local architecture). See [upgrading.md](upgrading.md) and
[rollback.md](rollback.md) for upgrade and rollback behavior.

See [Rackonte server updates](server-updates.md) for the native coordinator (default for Rackonte native layouts), approval policy, backup ownership and recovery limits.
