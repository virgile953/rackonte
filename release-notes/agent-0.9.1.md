# Rackonte Agent 0.9.1

Agent 0.9.1 fixes Windows service failure detection; API `v1` and protocol `1` are unchanged.

## Fixed

- Windows services stopped with `ERROR_SERVICE_NEVER_STARTED (1077)` are no longer reported as failed. They remain in the service inventory with their stopped state, and only genuine failures trigger `service-failed` incidents.
- `ERROR_SERVICE_SPECIFIC_ERROR (1066)` counts as a failure only when the service-specific exit code is nonzero. Clean stops (`0`), disabled services (`1058`), not-active services (`1062`), and unrelated service-specific exit codes no longer mark a service failed.

## Compatibility and limitations

- Windows agent features require Server `0.5.0+`; no server release or database migration is included.
- Linux `amd64`/`arm64` and Windows `amd64` targets are unchanged; existing protocol-1 agents remain compatible.
- Windows service inventory still uses the existing `systemd` collector key.

## Upgrade and rollback

- Roll out the signed Windows `amd64` agent `0.9.1` artifact to affected machines and verify `monitoring-agent.exe --version` reports `0.9.1` and matches the published SHA-256. Existing identity and configuration are preserved. Linux `0.9.1` is unchanged from `0.9.0` and does not require rollout.
- If needed, roll back Windows machines to the retained, verified `0.9.0` artifact. Service inventory and monitoring continue normally during rollback.
