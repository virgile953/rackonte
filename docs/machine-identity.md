# Machine identity lifecycle

Each monitored Linux or Windows host has one stable machine identity (`machines.id`, a
UUID). Telemetry, incidents, operations and audit records refer to that id.
The agent authenticates with a separate bearer credential (`mch_...`).

## Enrollment token creation

- An administrator creates an enrollment token through
  `POST /api/v1/enrollment-tokens` (fresh administrator session required).
- Tokens are `enr_` values generated with 32 random bytes. Only a SHA-256 hash
  with `MACHINE_TOKEN_PEPPER` and a short display prefix are stored.
- The raw token is returned exactly once in the creation response. It is
  never written to logs, audit records, lists or diagnostics.
- `ttlSeconds` is clamped to 60 seconds–24 hours (default 1 hour). Tokens are
  single-use; using or revoking one invalidates it immediately.
- `autoApprove` defaults to `true` for manual convenience and can be set to
  `false` so a new machine enters `pending` and must be approved explicitly by
  an administrator. A `recover` token must be bound to an existing machine id.

## Enrollment and approval

`POST /api/v1/agents/enroll` exchanges one valid, unexpired token plus machine
metadata for a machine identity and a new agent credential:

- A token not bound to a machine creates the identity supplied by the agent.
  Duplicate identities are rejected with `409 duplicate_identity`; recovery
  must use a token bound to the existing machine.
- A manual token with `autoApprove=false` creates a `pending` machine with
  monitoring disabled. `POST /api/v1/machines/:id/approve` (fresh admin)
  enables monitoring and records `machine.approved`.
- A token bound to an existing machine performs credential recovery: the
  machine id, display metadata, history and telemetry are preserved, the
  metadata is refreshed, monitoring is enabled and **all previous credentials
  are revoked and rotated**. The response contains the new raw `mch_`
  credential exactly once.
- Successful enrollment records `agent.enrolled` in the audit log without
  token or credential values.

## Agent authentication and rotation

- The agent presents `Authorization: Bearer mch_...` on the agent ingress
  WebSocket. The server hashes the credential with the pepper, rejects
  revoked or unknown values and updates `lastUsedAt` at most once per minute.
- Credentials are scoped to one machine. They cannot call the dashboard API.
- Only one live agent socket is kept per machine. A new authenticated
  connection replaces the old one (`4001` close code).
- Revoking credentials (`POST /api/v1/machines/:id/credentials/revoke`,
  rotation during re-enrollment or deletion) emits an internal revocation
  event that closes the affected agent socket (`4003 serverRevoked`) before
  any further commands are delivered.

## Revocation, removal and re-enrollment

- Administrative credential revocation marks active credentials revoked
  immediately; an agent must re-enroll with a new token to reconnect.
- Deleting a machine (`DELETE /api/v1/machines/:id`, fresh administrator
  session) first asks the connected agent to remove itself with the
  authenticated `self_uninstall` command. The agent must advertise both
  `commands` and `self-uninstall`; the server policy, credential and all local
  data stay intact if the agent rejects the command, times out or does not
  support it. After the agent acknowledges, the server revokes credentials,
  disconnects the live socket and deletes the machine row plus every
  machine-scoped row: dependent telemetry, samples, incidents, credentials,
  commands, provisioning jobs, latency rollups and enrollment tokens are
  removed, and in-memory caches are cleared. The audit record
  `machine.removed` retains the request outcome (`agentUninstalled`,
  `localOnly`).
- Local-only removal is explicit: `DELETE /api/v1/machines/:id` with JSON body
  `{"force":true}` deletes the same local database state without contacting the
  agent, leaving the installed agent on the host. Use this for offline, legacy
  agents without the `self-uninstall` capability, or hosts where
  `localRestrictions.disableRemoteManagement` blocks remote management. The
  JSON response shape is `{removed, agentUninstalled, localOnly}`.
- Backups created earlier still contain deleted records; deletion is
  intentional data removal, not credential recovery.
- Re-enrolling a **new** agent for the same host with a normal token creates a
  new machine id; historical telemetry remains attached to the old identity.
  To keep history for the same machine, use a recovery token bound to that
  machine id and rerun the installer with explicit recovery (Linux
  `recover=1` on `/install.sh` or `monitoring-agent enroll --replace-identity`;
  Windows `-RecoverIdentity`). The agent refuses to overwrite an existing
  identity unless `--replace-identity` is given, requires an existing enrolled
  configuration, and preserves its local configuration. The server rejects a
  recovery token presented with a different requested machine id
  (`409 identity_mismatch`) and keeps the token unconsumed.
- Token cleanup removes tokens 24 hours after expiry. Credential rows remain
  as metadata tombstones (hash and prefix, never the raw value).

## What is never persisted or displayed

- Raw `enr_` tokens after creation; raw `mch_` credentials after enrollment.
- Full credential hashes in API responses; only prefix, timestamps and
  revoked state are listed.
- Credentials in logs, audits, error messages, diagnostic exports or frontend
  query caches. The one-time API responses are marked `Cache-Control: no-store`.
