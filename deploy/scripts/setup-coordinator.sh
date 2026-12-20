#!/usr/bin/env bash
set -euo pipefail
# Installs system identities and service policy for the default Rackonte native
# coordinator. Run as root on a host that already has a Rackonte native release
# under /opt/rackonte/current and /etc/rackonte/rackonte.env.
if [[ ${EUID} -ne 0 ]]; then
  echo "Run as root (sudo)." >&2
  exit 1
fi
release_dir=${RACKONTE_RELEASE_DIR:-/opt/rackonte/current}
bun_bin=${BUN_BIN:-/usr/bin/bun}
getent group rackonte >/dev/null || groupadd --system rackonte
getent passwd rackonte >/dev/null || useradd --system --gid rackonte --home-dir /var/lib/rackonte --shell /usr/sbin/nologin rackonte
getent group rackonte-control >/dev/null || groupadd --system rackonte-control
getent group rackonte-provisioner >/dev/null || groupadd --system rackonte-provisioner
getent passwd rackonte-provisioner >/dev/null || useradd --system --gid rackonte-provisioner --home-dir /var/lib/rackonte-provisioner --shell /usr/sbin/nologin rackonte-provisioner
getent passwd rackonte-updater >/dev/null || useradd --system --gid rackonte-control --home-dir /var/lib/rackonte-updater --shell /usr/sbin/nologin rackonte-updater
usermod -aG rackonte-control rackonte
usermod -aG rackonte rackonte-provisioner
install -d -o rackonte-updater -g rackonte -m 0750 /opt/rackonte /opt/rackonte/releases
install -d -o rackonte -g rackonte -m 2770 /var/lib/rackonte
install -d -o rackonte -g rackonte -m 2770 /var/lib/rackonte/key-inbox
install -d -o rackonte-provisioner -g rackonte-provisioner -m 0750 /var/lib/rackonte-provisioner
install -d -o root -g rackonte -m 0750 /etc/rackonte
install -d -o rackonte-provisioner -g rackonte-provisioner -m 0700 /etc/rackonte/ssh-keys
install -d -o root -g rackonte-control -m 0750 /etc/rackonte/updater
# Explicit, opt-in coordinator policy initialization. Existing policy files are never
# overwritten so an install/upgrade cannot silently broaden update privileges.
if [[ -n "${RACKONTE_COORDINATOR_POLICY:-}" ]]; then
  update_mode="${RACKONTE_COORDINATOR_POLICY}"
  case "$update_mode" in
    disabled|manual|dashboard-approved) ;;
    *) echo "RACKONTE_COORDINATOR_POLICY must be disabled, manual or dashboard-approved" >&2; exit 1 ;;
  esac
  if [[ -e /etc/rackonte/updater/policy.json ]]; then
    echo "Existing /etc/rackonte/updater/policy.json preserved (remove or migrate it explicitly to change policy)."
  else
    update_channels="${RACKONTE_UPDATE_CHANNELS:-stable}"
    case "$update_channels" in
      stable|beta|stable,beta|beta,stable) ;;
      *) echo "RACKONTE_UPDATE_CHANNELS must be stable, beta or stable,beta" >&2; exit 1 ;;
    esac
    update_catalog_url="${RACKONTE_UPDATE_CATALOG_URL:-https://virgile953.github.io/rackonte/release-catalog.json}"
    allow_migrations="${RACKONTE_ALLOW_DATABASE_MIGRATIONS:-false}"
    case "$allow_migrations" in
      true|false) ;;
      *) echo "RACKONTE_ALLOW_DATABASE_MIGRATIONS must be true or false" >&2; exit 1 ;;
    esac
    if [[ "$update_mode" == "dashboard-approved" && ! -f /etc/rackonte/updater/public.pem ]]; then
      if [[ -f "${release_dir}/official-distribution.json" ]]; then
        env KEY_OUT=/etc/rackonte/updater/public.pem DIST_FILE="${release_dir}/official-distribution.json" \
          "$bun_bin" -e 'const dist = await Bun.file(process.env.DIST_FILE).json(); const keys = (dist.keys ?? []).filter((k) => !k.status || k.status === "active").map((k) => k.publicKey); if (!keys.length) throw new Error("No active embedded official release public keys in this release"); await Bun.write(process.env.KEY_OUT, keys.join("\n") + "\n", { mode: 0o600 });'
      else
        echo "dashboard-approved policy requires operator-provided /etc/rackonte/updater/public.pem or an official release build with embedded public keys" >&2
        exit 1
      fi
      chown root:rackonte-control /etc/rackonte/updater/public.pem
      chmod 0640 /etc/rackonte/updater/public.pem
    fi
    env MODE="$update_mode" CHANNELS="$update_channels" CATALOG_URL="$update_catalog_url" ALLOW_MIGRATIONS="$allow_migrations" POLICY_OUT=/etc/rackonte/updater/policy.json \
      "$bun_bin" -e 'const mode = process.env.MODE; const channels = process.env.CHANNELS.split(","); const policy = { schemaVersion: 1, mode, allowedChannels: channels, allowDatabaseMigrations: process.env.ALLOW_MIGRATIONS === "true" }; if (mode === "dashboard-approved") { const url = new URL(process.env.CATALOG_URL); if (url.protocol !== "https:") throw new Error("Coordinator catalog URL must use HTTPS"); policy.catalogUrl = url.toString(); policy.trustedKeyFiles = ["public.pem"]; policy.planTtlMinutes = 30; } await Bun.write(process.env.POLICY_OUT, JSON.stringify(policy, null, 2) + "\n", { mode: 0o600 });'
    chown root:rackonte-control /etc/rackonte/updater/policy.json
    chmod 0640 /etc/rackonte/updater/policy.json
    echo "Coordinator policy initialized with mode=${update_mode}; operator-owned and not writable by the application."
  fi
fi
if command -v setfacl >/dev/null 2>&1 && [[ -d /var/lib/rackonte ]]; then
  # SQLite read-only connections in WAL mode still need directory write access
  # to create WAL/SHM sidecars when they are absent after a clean stop.
  setfacl -m u:rackonte-updater:rwx /var/lib/rackonte
  setfacl -d -m u::rwx,g::rwx,o::---,u:rackonte-updater:rw-,m::rwx /var/lib/rackonte
  for state_file in /var/lib/rackonte/monitoring.sqlite /var/lib/rackonte/monitoring.sqlite-wal /var/lib/rackonte/monitoring.sqlite-shm; do
    [[ -e "$state_file" ]] && setfacl -m u:rackonte-updater:rw- "$state_file"
  done
fi
if [[ -f ${release_dir}/lib/rackonte-updater.js ]]; then
  install -o root -g root -m 0644 "${release_dir}/lib/rackonte-updater.js" /usr/local/lib/rackonte-updater.js
fi
install -o root -g root -m 0644 "${release_dir}/deploy/systemd/rackonte.service" /etc/systemd/system/rackonte.service
install -o root -g root -m 0644 "${release_dir}/deploy/systemd/rackonte-provisioner.service" /etc/systemd/system/rackonte-provisioner.service
install -o root -g root -m 0644 "${release_dir}/deploy/systemd/rackonte-updater.service" /etc/systemd/system/rackonte-updater.service
if [[ -f ${release_dir}/deploy/polkit/50-rackonte-updater.rules ]]; then
  install -d -o root -g polkitd -m 0750 /etc/polkit-1/rules.d
  install -o root -g root -m 0644 "${release_dir}/deploy/polkit/50-rackonte-updater.rules" /etc/polkit-1/rules.d/50-rackonte-updater.rules
fi
if [[ -f /etc/rackonte/rackonte.env && -f /etc/rackonte/provisioner.env ]]; then
  install -d -o root -g root -m 0755 /etc/systemd/system/rackonte.service.d
  install -o root -g root -m 0644 "${release_dir}/deploy/systemd/rackonte-db-sharing.conf" /etc/systemd/system/rackonte.service.d/provisioning-db.conf
fi
systemctl daemon-reload
systemctl enable rackonte.service rackonte-updater.service
if [[ -f /etc/rackonte/provisioner.env ]]; then systemctl enable rackonte-provisioner.service; fi
echo "Coordinator installed. Start rackonte.service, rackonte-provisioner.service (optional) and rackonte-updater.service."
