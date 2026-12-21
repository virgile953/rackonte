export const AGENT_UNINSTALL_HELPER_PATH = '/usr/local/lib/rackonte-agent/uninstall-agent'
export const AGENT_UNINSTALL_SERVICE_PATH = '/etc/systemd/system/rackonte-agent-uninstall.service'
export const AGENT_UNINSTALL_PATH_UNIT_PATH = '/etc/systemd/system/rackonte-agent-uninstall.path'
export const AGENT_UNINSTALL_MARKER_PATH = '/var/lib/monitoring-agent/uninstall-request'

export function uninstallHelperScript(): string {
  return `#!/bin/sh
set -eu
if [ "$(id -u)" -ne 0 ]; then
  echo "Rackonte agent self-uninstall must run as root." >&2
  exit 1
fi
# Give the agent time to deliver command_result before stopping its service.
sleep 2
systemctl disable --now rackonte-agent-uninstall.path >/dev/null 2>&1 || true
rm -f ${AGENT_UNINSTALL_MARKER_PATH}
systemctl disable --now monitoring-agent.service >/dev/null 2>&1 || true
systemctl disable --now rackonte-agent.service >/dev/null 2>&1 || true
rm -f /etc/systemd/system/monitoring-agent.service \\
      /etc/systemd/system/rackonte-agent.service \\
      ${AGENT_UNINSTALL_PATH_UNIT_PATH} \\
      ${AGENT_UNINSTALL_SERVICE_PATH} \\
      /usr/local/bin/monitoring-agent \\
      /usr/local/bin/rackonte-agent
systemctl daemon-reload >/dev/null 2>&1 || true
rm -rf /var/lib/monitoring-agent /etc/monitoring-agent /usr/local/lib/rackonte-agent
userdel monitoring-agent >/dev/null 2>&1 || true
`
}

export function uninstallServiceUnit(): string {
  return `[Unit]
Description=Rackonte Agent Self-Uninstall
After=local-fs.target

[Service]
Type=oneshot
ExecStart=${AGENT_UNINSTALL_HELPER_PATH}
TimeoutStartSec=300
`
}

export function uninstallPathUnit(): string {
  return `[Unit]
Description=Watch for Rackonte Agent self-uninstall request

[Path]
PathExists=${AGENT_UNINSTALL_MARKER_PATH}
Unit=rackonte-agent-uninstall.service

[Install]
WantedBy=multi-user.target
`
}

export function systemdUnit(): string {
  return `[Unit]
Description=Rackonte Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=monitoring-agent
Group=monitoring-agent
ExecStart=/usr/local/bin/monitoring-agent --config /etc/monitoring-agent/agent.json
Restart=always
RestartSec=5
TimeoutStopSec=20
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=no
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
RestrictNamespaces=yes
RestrictRealtime=yes
LockPersonality=yes
MemoryDenyWriteExecute=no
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
ReadWritePaths=/var/lib/monitoring-agent /etc/monitoring-agent
CapabilityBoundingSet=
AmbientCapabilities=
MemoryMax=256M
TasksMax=256

[Install]
WantedBy=multi-user.target
Alias=rackonte-agent.service
`
}
