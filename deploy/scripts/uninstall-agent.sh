#!/usr/bin/env bash
set -euo pipefail
# Removes the agent service, binary and self-uninstall helper. Pass --purge to
# also delete local configuration, buffered telemetry and the service user.
if [[ ${EUID} -ne 0 ]]; then
  echo "Run as root (sudo)." >&2
  exit 1
fi
systemctl disable --now rackonte-agent-uninstall.path 2>/dev/null || true
systemctl disable --now monitoring-agent.service 2>/dev/null || true
systemctl disable --now rackonte-agent.service 2>/dev/null || true
rm -f /var/lib/monitoring-agent/uninstall-request \
  /etc/systemd/system/monitoring-agent.service \
  /etc/systemd/system/rackonte-agent.service \
  /etc/systemd/system/rackonte-agent-uninstall.path \
  /etc/systemd/system/rackonte-agent-uninstall.service \
  /usr/local/bin/monitoring-agent \
  /usr/local/bin/rackonte-agent
rm -rf /usr/local/lib/rackonte-agent
systemctl daemon-reload
if [[ ${1:-} == "--purge" ]]; then
  rm -rf /var/lib/monitoring-agent /etc/monitoring-agent
  userdel monitoring-agent 2>/dev/null || true
  echo "Agent, configuration and buffered telemetry removed."
else
  echo "Agent removed. Identity files remain in /var/lib/monitoring-agent; pass --purge to delete them."
fi
