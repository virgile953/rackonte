# Dependency review and supply-chain hygiene

This record documents the dependency inventory and checks performed during the open-source
hardening pass. Automated weekly update proposals are configured in `.github/dependabot.yml` for
Bun, Go modules, Docker and GitHub Actions.

## Inventory

- **Bun workspace**: server (`better-auth`, `hono`, `drizzle-orm`, `nodemailer`, `zod`), web
  (`react`, `vite`, TanStack Query/Router, `better-auth` client) and shared workspace packages;
  development tooling (`@biomejs/biome`, TypeScript, Playwright, `drizzle-kit`).
- **Go agent**: `github.com/gorilla/websocket v1.5.3`, `golang.org/x/sys v0.51.0` (BSD-3-Clause;
  Windows service APIs, native collector syscalls and ACL helpers) and
  `github.com/Microsoft/go-winio v0.6.4` (MIT; Docker named-pipe transport on Windows). All are
  CGO-free and pinned in `go.mod`/`go.sum`. Minimum language version in `go.mod` is Go 1.27.0.
  CI and release builds use Go 1.27.5 or newer.
- **Containers**: `deploy/docker/Dockerfile` uses `oven/bun:1.4-alpine` for build and runtime.
- **GitHub Actions**: checkout, setup-bun, setup-go, upload-artifact and workflow actions.

## Findings and remediation

- `bun audit --production`: no vulnerabilities reported (runtime/production dependency set).
- Full dev-inclusive `bun audit`: one moderate advisory, `esbuild <=0.24.2` (GHSA-67mh-4wv8-2f99,
  development server request exposure), through `drizzle-kit`'s `@esbuild-kit/core-utils` chain
  (`esbuild@0.18.20`). The runtime application does not ship this dependency or expose an esbuild
  dev server. `bun audit fix` cannot upgrade it within the dependent range; remediation requires an
  upstream drizzle-kit release or replacing drizzle-kit. Do not force-override this chain. Tracked
  by Dependabot and re-check on each dependency update.
- `govulncheck ./...` with the local Go 1.27.4 toolchain reported four standard-library advisories
  fixed in Go 1.27.5 (`GO-2026-7052`, `GO-2026-7051`, `GO-2026-7049`, `GO-2026-7038`) reachable
  through net/http, encoding/json and httputil; no vulnerability was reported in required module
  `gorilla/websocket`. CI and release builds must use Go 1.27.5 or newer; the developer environment
  toolchain should be upgraded to match. The module requires Go 1.27.0 or newer.
- Docker base image tags are not digest-pinned locally; pin digests or rely on reviewed Dependabot
  digest update PRs for reproducible production builds.
- GitHub Actions references use maintained major version tags; Dependabot updates them. A future
  release-engineering pass can pin full commit SHAs after repository publication.
- Local secret scan of tracked files found only intentional fictional fixtures/placeholders
  (`agent.dev.example.json`, route-inventory test token, redaction test markers). No `.env`,
  private key, database, backup or generated artifact is tracked. CI runs `gitleaks` secret scanning
  and dependency review for pull requests.

## Continuous integration

`.github/workflows/ci.yml` now runs production dependency audit, Go `govulncheck`, pull-request
dependency review and Gitleaks secret scanning alongside format/lint/typecheck/Bun tests/protocol
contracts/Go tests/race/build and Docker smoke. Workflows retain minimal `contents: read`
permissions and do not receive deployment or signing credentials. For organization-owned GitHub
repositories, Gitleaks may require configuring `GITLEAKS_LICENSE`; individual open-source
repositories can run without it. Enable GitHub private vulnerability reporting before publication so
`SECURITY.md` has an active private channel.
