import {
  AGENT_UNINSTALL_HELPER_PATH,
  AGENT_UNINSTALL_PATH_UNIT_PATH,
  AGENT_UNINSTALL_SERVICE_PATH,
  uninstallHelperScript,
  uninstallPathUnit,
  uninstallServiceUnit,
} from '../provisioning/agent-install.ts'

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Shell installer served by `GET /install.sh`.
 *
 * The script verifies the downloaded agent against the checksum advertised by
 * the download endpoint and writes the same systemd unit and configuration
 * layout documented in docs/agent-installation.md.
 */
export function installScript(
  base: string,
  agentServer: string,
  token: string,
  recoverIdentity = false,
): string {
  const quotedBase = shellQuote(base)
  const quotedToken = shellQuote(token)
  const service = `[Unit]
Description=Rackonte Agent
Documentation=${base}/docs/agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=monitoring-agent
Group=monitoring-agent
ExecStart=/usr/local/bin/monitoring-agent --config /etc/monitoring-agent/agent.json
Restart=always
RestartSec=5s
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
ReadWritePaths=/var/lib/monitoring-agent /etc/monitoring-agent
CapabilityBoundingSet=
AmbientCapabilities=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
MemoryMax=256M
TasksMax=256
TimeoutStopSec=20s

[Install]
WantedBy=multi-user.target
Alias=rackonte-agent.service
`
  return `#!/bin/sh
set -eu
umask 077
BASE=${quotedBase}
TOKEN=${quotedToken}
if [ "$(id -u)" -ne 0 ]; then
  echo "This installer must run as root (use sudo)." >&2
  exit 1
fi
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac
if ! command -v systemctl >/dev/null 2>&1; then
  echo "systemd is required." >&2
  exit 1
fi
RECOVER=${recoverIdentity ? '1' : '0'}
if [ -e /etc/monitoring-agent/agent.json ] || [ -e /etc/rackonte/agent.json ] || [ -e /usr/local/bin/rackonte-agent ] || systemctl is-active --quiet monitoring-agent.service || systemctl is-active --quiet rackonte-agent.service; then
  if [ "$RECOVER" != "1" ]; then
    echo "An agent installation exists. Use the update workflow to preserve its identity, or pass recover=1 with a machine-bound recovery token." >&2
    exit 1
  fi
fi
if [ "$RECOVER" = "1" ] && [ ! -f /etc/monitoring-agent/agent.json ]; then
  echo "Identity recovery requires an existing enrolled /etc/monitoring-agent/agent.json." >&2
  exit 1
fi
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
echo "Downloading Rackonte Agent ($ARCH)..."
curl -fsSL "$BASE/api/v1/agents/download?token=$TOKEN&arch=$ARCH" -o "$TMP"
EXPECTED="$(curl -fsSI "$BASE/api/v1/agents/download?token=$TOKEN&arch=$ARCH" | tr -d '\\r' | awk -F': ' 'tolower($1)=="x-checksum-sha256" {print $2}')"
if [ -z "$EXPECTED" ] || [ "$(sha256sum "$TMP" | awk '{print $1}')" != "$EXPECTED" ]; then
  echo "Agent checksum verification failed." >&2
  exit 1
fi
if ! id monitoring-agent >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/monitoring-agent --shell /usr/sbin/nologin monitoring-agent
fi
install -d -o monitoring-agent -g monitoring-agent -m 0750 /var/lib/monitoring-agent
install -d -o monitoring-agent -g monitoring-agent -m 0700 /etc/monitoring-agent
if [ "$RECOVER" != "1" ]; then
  install -m 0755 "$TMP" /usr/local/bin/monitoring-agent
  ln -s /usr/local/bin/monitoring-agent /usr/local/bin/rackonte-agent
  cat > /etc/monitoring-agent/agent.json <<'AGENT_CONFIG'
${JSON.stringify(
  {
    serverUrl: agentServer,
    enrollmentToken: token,
    dataDir: '/var/lib/monitoring-agent',
    dockerEnabled: false,
    updatesEnabled: true,
  },
  null,
  2,
)}
AGENT_CONFIG
  chown monitoring-agent:monitoring-agent /etc/monitoring-agent/agent.json
  chmod 0600 /etc/monitoring-agent/agent.json
else
  systemctl stop monitoring-agent.service || true
  install -m 0755 "$TMP" /usr/local/bin/monitoring-agent
  ln -sf /usr/local/bin/monitoring-agent /usr/local/bin/rackonte-agent
fi
cat > /etc/systemd/system/monitoring-agent.service <<'UNIT'
${service}UNIT
install -d -o root -g root -m 0755 /usr/local/lib/rackonte-agent
cat > ${AGENT_UNINSTALL_HELPER_PATH} <<'UNINSTALL_HELPER'
${uninstallHelperScript()}UNINSTALL_HELPER
chmod 0755 ${AGENT_UNINSTALL_HELPER_PATH}
cat > ${AGENT_UNINSTALL_SERVICE_PATH} <<'UNINSTALL_SERVICE'
${uninstallServiceUnit()}UNINSTALL_SERVICE
cat > ${AGENT_UNINSTALL_PATH_UNIT_PATH} <<'UNINSTALL_PATH'
${uninstallPathUnit()}UNINSTALL_PATH
systemctl daemon-reload
if [ "$RECOVER" = "1" ]; then
  printf '%s' "$TOKEN" | /usr/local/bin/monitoring-agent enroll --replace-identity --config /etc/monitoring-agent/agent.json
  chown monitoring-agent:monitoring-agent /etc/monitoring-agent/agent.json
  chmod 0600 /etc/monitoring-agent/agent.json
  systemctl enable --now monitoring-agent.service rackonte-agent-uninstall.path
  echo "Rackonte Agent identity recovered. Existing configuration was preserved."
else
  systemctl enable --now monitoring-agent.service rackonte-agent-uninstall.path
  echo "Rackonte Agent installed. Verify the machine appears in the dashboard."
fi
`
}
