# Permissions and authorization

Authorization is evaluated server-side. `apps/server/src/security/permissions.ts` is the central
policy; HTTP routes, services, workers and WebSocket handlers call it rather than duplicating rules.
Frontend hiding of controls is only a usability aid. Authorization (identity, role, freshness) is
separate from operational availability (mode, worker, machine state, capabilities): an offline
machine returns an availability reason even for an authorized administrator, while an anonymous or
insufficient-role caller never reaches availability checks.

## Roles and session freshness

- **Anonymous**: only health/readiness, authentication endpoints, token-gated enrollment and agent
  artifact downloads are reachable without a dashboard session.
- **Viewer**: read-only access to operational monitoring data (machines, telemetry, incidents,
  alerts, notifications list, releases list, backups list, settings read). Cannot mutate or read
  administrator secrets/configuration. Denied with `403 forbidden` (`unauthorized` if
  unauthenticated).
- **Administrator**: all administrator routes and mutations. Denied with `403 forbidden` unless
  the session is also fresh/2FA-satisfied as required.
- **Fresh administrator**: an administrator whose session was created less than 24 hours ago.
  Older sessions receive `403 reauth_required`; the UI prompts reauthentication/sign-out. Missing or
  invalid timestamps fail closed. Sensitive mutations use this requirement, including:
  settings update; machine management configuration, approval, actions, delete, agent update,
  credential revoke, authorizations and Wake-on-LAN; enrollment token create/revoke; latency target
  changes and refresh; provisioning job creation/cancel, host-key scan/approve and agent updates;
  rollout creation/cancel/actions; notification test delivery; backup creation; speedtest launch,
  cancel, defaults and server registry changes/probes; centralized agent configuration global
  defaults update, profile deletion, machine rollback apply and bulk apply.
- **Two-factor requirement**: when `authentication.twoFactorRequiredForAdmins` is enabled, any
  administrator requirement on an account without TOTP enabled returns `403 two_factor_required`.
  Viewers and the user's own `/api/v1/auth/me` remain readable so the administrator can enroll.
  Changing this setting also uses the fresh-session requirement.
- Administrators can read their own session through `GET /api/v1/auth/me`; sign-out uses
  `POST /api/v1/auth/logout`, which revokes the session and closes its dashboard WebSockets.

## Route policy inventory

`tests/route-policy.ts` classifies every HTTP path/method with one of: `public`,
`auth-handler`, `mcp-bearer`, `mcp-oauth`, `enrollment-token`, `upgrade-only`, `authenticated`,
`admin`, `admin-fresh`. `tests/route-inventory.test.ts` and `tests/routes.test.ts` verify the
inventory and runtime authorization (anonymous, viewer, admin, stale admin, fresh admin, MCP bearer
and OAuth protocol endpoints). When adding a route, update the canonical inventory; an unclassified
route fails the architecture tests.

## MCP permissions

The MCP server at `/mcp` uses bearer tokens rather than dashboard session cookies. A static
`MCP_API_TOKEN` acts as `MCP_TOKEN_ROLE` (`admin` or `viewer`). OAuth tokens issued to ChatGPT or
other OAuth clients act as the authorizing dashboard user's current role; admin 2FA requirements
apply. Viewers can call read tools (`list_machines`, `get_machine_details`, `get_machine_usage`,
`list_backups`, and `get_logs` without audit scope). Administrator tools are
`create_enrollment_token`, `create_backup`, `refresh_latency_probes` and audit/all-scope
`get_logs`. Mutating tools are denied in demonstration mode and record audit events. See
[mcp.md](mcp.md).

## Operating modes and availability

| Operation / capability                             | Anonymous             | Viewer | Admin                             | Fresh admin | `monitoring` (default)                                                                    | `managed`                                                                                                                       | `provisioning`                                                                         | Demo mode                                                  |
| -------------------------------------------------- | --------------------- | ------ | --------------------------------- | ----------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Health/readiness                                   | Yes                   | Yes    | Yes                               | Yes         | Yes                                                                                       | Yes                                                                                                                             | Yes                                                                                    | Yes                                                        |
| Dashboard login/session/TOTP                       | Auth endpoints        | Yes    | Yes                               | Yes         | Yes                                                                                       | Yes                                                                                                                             | Yes                                                                                    | Local demo login                                           |
| Read machines/telemetry/history/alerts/incidents   | No                    | Yes    | Yes                               | Yes         | Yes                                                                                       | Yes                                                                                                                             | Yes                                                                                    | Synthetic reads                                            |
| Configure alerts/rules/notifications/settings      | No                    | No     | Yes (fresh for settings)          | Yes         | Yes (operational features)                                                                | Yes                                                                                                                             | Yes                                                                                    | Only allowlisted safe mutations; external delivery blocked |
| Agent enrollment (valid token)                     | If token valid/policy | n/a    | n/a                               | n/a         | Yes (no external side effects beyond enrollment)                                          | Yes                                                                                                                             | Yes                                                                                    | Blocked (`demo_mode`)                                      |
| Agent telemetry, inventory, latency reports        | Agent credential only | n/a    | n/a                               | n/a         | Yes                                                                                       | Yes                                                                                                                             | Yes                                                                                    | Agent listener disabled                                    |
| Agent commands (refresh inventory/collectors/etc.) | No                    | No     | Fresh required                    | Yes         | No (`management_disabled`)                                                                | Yes                                                                                                                             | Yes                                                                                    | Blocked (`demo_mode`)                                      |
| SSH machine operations / Wake-on-LAN               | No                    | No     | Fresh required                    | Yes         | No (`management_disabled`)                                                                | Yes (allowlisted fixed actions)                                                                                                 | Yes                                                                                    | Blocked (`demo_mode`)                                      |
| Provisioning install/update/rollback               | No                    | No     | Fresh required                    | Yes         | No SSH (`provisioning_disabled`); Windows helper updates disabled (`management_disabled`) | No SSH (`provisioning_disabled`); Windows helper update/rollback allowed with `agent_update.v1` + per-machine remote management | Yes (Linux SSH; Windows helper with `agent_update.v1` + per-machine remote management) | Blocked (`demo_mode`)                                      |
| Speedtest launch/cancel/server probe               | No                    | No     | Fresh required                    | Yes         | Explicit user trigger if `SPEEDTEST_ENABLED`                                              | Same                                                                                                                            | Same                                                                                   | Blocked (`demo_mode`)                                      |
| Synthetic monitor checks/probes                    | No                    | No     | Admin mutation; worker execution  | —           | Allowed if enabled                                                                        | Allowed                                                                                                                         | Allowed                                                                                | Execution blocked (`demo_mode`)                            |
| Notification test delivery                         | No                    | No     | Fresh required                    | Yes         | Blocked externally in demo; otherwise configured destinations                             | Same                                                                                                                            | Same                                                                                   | Blocked (`demo_mode`)                                      |
| Backup creation                                    | No                    | No     | Fresh required                    | Yes         | Local SQLite snapshot allowed                                                             | Same                                                                                                                            | Same                                                                                   | Allowed (demo data directory)                              |
| Agent configuration read/overview/history          | No                    | Yes    | Yes                               | Yes         | Yes (monitoring preferences only)                                                         | Same                                                                                                                            | Same                                                                                   | Synthetic scenario data                                    |
| Agent configuration edit/preview/profile CRUD/bulk | No                    | No     | Yes (fresh for listed operations) | Yes         | Yes (no SSH/provisioning required)                                                        | Same                                                                                                                            | Same                                                                                   | Allowlisted local simulation; external publish guarded     |

Management and provisioning permissions are independent of machine online state. A machine-level
operation additionally requires: monitoring/management mode enabled; machine `managementEnabled`;
valid SSH fields and approved host key for SSH actions; allowlisted host; exact service, container or
backup authorization record; required capabilities (for example sudo availability). Agent commands
require the agent online and its `commands` capability. Unsupported capabilities return
`agent_capability_missing` / `unsupported_operation` rather than granting broader access.

## Stable permission reason codes

Central decisions expose stable codes with HTTP status and category:

- Authentication/authorization: `unauthorized` (401), `forbidden` (403), `reauth_required` (403),
  `two_factor_required` (403).
- Mode/configuration: `management_disabled` (403), `provisioning_disabled` (403).
- Operational availability: `agent_offline` (422), `agent_capability_missing` (422),
  `machine_management_disabled` (422), `ssh_management_incomplete` (422),
  `host_key_not_approved` (422), `host_not_allowed` (422), `target_not_authorized` (403),
  `sudo_unavailable` (422), `wol_not_configured` / `wol_relay_required` (422),
  `unsupported_operation` (422), `worker_unavailable` (503).
- Demonstration: `demo_mode` (403) with the explicit message that the action could contact real
  infrastructure.
- Centralized configuration concurrency (409): `version_required`, `version_conflict`,
  `preview_required`, `stale_preview`, `preview_expired`, `profile_in_use`,
  `new_generation_required`; validation/capability errors use `422` with typed issues
  (`unsupported_agent`, `unsupported_collector`, `invalid_interval`, `local_ownership`, etc.).
  These are returned before any state change and preserve existing edits/drafts in the UI.

Denied requests make no application-state changes (verified for monitoring-only management and
provisioning denial tests, route policy tests and demonstration execution tests). Provisioning
worker jobs re-evaluate mode, demonstration restrictions, host allowlist, host-key approval,
machine management configuration, target authorization and sudo availability before execution; if
permissions/configuration changed after queueing, the job fails closed with a stable code (for
example `management_disabled`, `provisioning_disabled`, `management_changed`, `host_not_allowed`,
`host_key_not_approved`, `target_revoked`, `sudo_unavailable`, `demo_mode`, `unsupported_operation`)
and the failure/completion is audited.

The dashboard shows the configured operating mode and enabled features (`GET /api/v1/system/mode`,
Settings → General). There is no enterprise RBAC hierarchy; viewer/admin roles remain intentional.

## Software updates permissions

Version availability, release metadata/details and cache inventory are readable by authenticated
users including viewers. Manual discovery checks and agent update previews require an administrator;
mutating actions require an administrator and the existing fresh-session requirement where
sensitive: release source/channel/settings changes, local signed release import, artifact download
control/cancel/retry/pin/remove, retention enforcement and starting agent update rollouts. Removing
operator-supplied artifacts, bypassing protected rollback artifacts or editing trusted signing keys
from ordinary dashboard requests is rejected. Route classification is recorded for every route in
`tests/route-policy.ts` and verified by `tests/route-inventory.test.ts`; demo mode guards and
`assertExternalExecutionAllowed` remain at execution boundaries. Audit records cover settings/source/
channel changes, manual checks, downloads, imports, removals, pinning, verification failures and
rollout initiation/cancellation without logging credentials or authorization headers.

See [Rackonte server updates](server-updates.md) for the native coordinator (default for Rackonte native layouts), approval policy, backup ownership and recovery limits.
