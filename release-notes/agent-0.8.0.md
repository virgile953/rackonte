# Rackonte Agent 0.8.0

## Added

- Added the capability-gated `self_uninstall` agent command. Agents advertise the optional
  `self-uninstall` capability only when the installer-provided root helper and systemd path unit
  are present and `localRestrictions.disableRemoteManagement` is not enabled.
- A `self_uninstall` command writes a marker under the agent data directory
  (`/var/lib/monitoring-agent/uninstall-request`). The root
  `rackonte-agent-uninstall.path` unit invokes the helper, which waits briefly so the command
  acknowledgement reaches the server, then stops and disables the agent service and removes the
  service/alias/path units, binary, symlinks, helper directory, configuration, data directory and
  `monitoring-agent` service account. The agent itself remains unprivileged.
- The updated installer and SSH provisioning install the root helper at
  `/usr/local/lib/rackonte-agent/uninstall-agent` along with
  `rackonte-agent-uninstall.service` and `rackonte-agent-uninstall.path`.

## Compatibility

- Agent version `0.8.0` on the stable channel for Linux AMD64 and ARM64.
- Agent protocol `1`; compatible with Rackonte Server `0.3.0` and existing enrolled machine
  identities, credentials, local configuration and local restrictions.
- No database migration or server API change is required for the agent itself. Server `0.3.0`
  requires the agent to advertise both `commands` and `self-uninstall` before sending the command;
  older agents and agents without the helper continue working normally and are eligible for the
  explicit server-side local-only removal fallback.
- A normal binary update does not install the helper or its systemd units. Existing hosts must be
  provisioned/installed with the updated installer (or have the helper files and units installed
  manually and the path unit enabled) before `self-uninstall` is advertised.
- `localRestrictions.disableRemoteManagement: true` rejects remote self-uninstall locally and hides
  the `self-uninstall` capability.

## Upgrade instructions

1. Download and verify the required Linux AMD64 or ARM64 `0.8.0` artifact from the signed release
   inventory.
2. Deploy it to selected eligible machines through the existing rollout or SSH provisioning
   workflow. Keep the existing `/etc/monitoring-agent/agent.json` identity, credentials and local
   configuration.
3. To enable dashboard self-uninstall on existing machines, install the new helper and units from
   the updated installer/provisioning flow (or manually install
   `/usr/local/lib/rackonte-agent/uninstall-agent`,
   `/etc/systemd/system/rackonte-agent-uninstall.service` and
   `/etc/systemd/system/rackonte-agent-uninstall.path` as root, then enable `--now` the path unit).
4. Verify `monitoring-agent --version` reports `0.8.0` and inspect the machine capabilities in the
   dashboard; `self-uninstall` should appear only when the helper is installed and remote management
   is not locally disabled.
5. The helper intentionally purges the host agent configuration, buffered data and service account
   when a server-initiated self-uninstall is acknowledged. Use the dashboard's **Delete locally
   only** option if the agent should remain installed.

## Rollback considerations

Retain the previously verified `0.7.0` agent artifact before rolling out. If needed, use the
existing agent rollout rollback workflow to return eligible machines to `0.7.0`; machine identity,
credentials and local configuration are preserved. The helper units may remain installed after a
binary rollback but are inert because `0.7.0` neither advertises nor writes the marker for
`self_uninstall`.
