import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { agentReleases, machines, provisioningJobs, telemetrySnapshots } from '@monitoring/database'
import { and, desc, eq, sql } from 'drizzle-orm'
import {
  AGENT_UNINSTALL_HELPER_PATH,
  AGENT_UNINSTALL_PATH_UNIT_PATH,
  AGENT_UNINSTALL_SERVICE_PATH,
  systemdUnit,
  uninstallHelperScript,
  uninstallPathUnit,
  uninstallServiceUnit,
} from '../../../modules/provisioning/agent-install.ts'
import { ProvisionError } from '../../../modules/provisioning/errors.ts'
import type { Step } from '../../../modules/provisioning/lifecycle.ts'
import {
  evaluateDemonstrationExecution,
  evaluateManagementEnabled,
  evaluateProvisioningEnabled,
} from '../../../security/permissions.ts'
import { resolvePlatform } from '../../platform.ts'
import type { ProvisioningWorkerContext } from './context.ts'
import type { ProvisioningJobRow } from './job-store.ts'

export async function runInstall(
  ctx: ProvisioningWorkerContext,
  row: ProvisioningJobRow,
): Promise<void> {
  const steps = (Array.isArray(row.steps) ? row.steps : []) as Step[]
  try {
    ctx.store.ensureNotCancelled(row)
    for (const decision of [
      evaluateManagementEnabled(ctx.config),
      evaluateProvisioningEnabled(ctx.config),
      evaluateDemonstrationExecution(ctx.config, 'provisioning'),
    ]) {
      if (!decision.allowed) throw new ProvisionError(decision.code, decision.message)
    }
    const host = row.host as string
    const port = row.port as number
    const username = row.username as string
    const credentialRef = row.credentialRef as string
    const machineId = row.machineId as string
    const machine = ctx.db.select().from(machines).where(eq(machines.id, machineId)).get()
    if (!machine) throw new ProvisionError('machine_missing', 'Machine no longer exists')
    if (
      resolvePlatform({
        platform: machine.platform,
        os: machine.os,
        capabilities: machine.capabilities,
      }) !== 'linux'
    ) {
      throw new ProvisionError(
        'unsupported_platform',
        'SSH provisioning is supported only for Linux machines',
      )
    }
    if (!ctx.service.isAllowedHost(host)) {
      throw new ProvisionError('host_not_allowed', 'SSH host is not in PROVISIONING_ALLOWED_HOSTS')
    }

    ctx.store.setStep(row.id, steps, 'connect', 'running')
    const ssh = ctx.ssh(ctx.config, row, { host, port, username, credentialRef })
    const connect = await ssh.run('true')
    if (connect.code !== 0)
      throw new ProvisionError('ssh_failed', 'SSH connection failed', connect.stderr)
    ctx.store.setStep(row.id, steps, 'connect', 'completed', 'Connection established')

    ctx.store.setStep(row.id, steps, 'host-key', 'running')
    const scan = await ctx.service.scanHost(host, port)
    const expected = row.hostKeyFingerprint
    const match = scan.find((key) => key.fingerprint === expected)
    if (!match)
      throw new ProvisionError(
        'host_key_mismatch',
        'SSH host key does not match the approved fingerprint',
      )
    ctx.store.setStep(row.id, steps, 'host-key', 'completed', 'Fingerprint verified')

    ctx.store.setStep(row.id, steps, 'detect', 'running')
    const osRelease = await ssh.run('cat /etc/os-release')
    if (osRelease.code !== 0)
      throw new ProvisionError('detect_failed', 'Unable to read /etc/os-release')
    const uname = await ssh.run('uname -m')
    const archRaw = uname.stdout.trim()
    const arch =
      archRaw === 'x86_64' || archRaw === 'amd64'
        ? 'amd64'
        : archRaw === 'aarch64' || archRaw === 'arm64'
          ? 'arm64'
          : null
    if (!arch)
      throw new ProvisionError(
        'unsupported_arch',
        `Unsupported architecture: ${archRaw || 'unknown'}`,
      )
    const distro = /^ID=([a-z]+)/m.exec(osRelease.stdout)?.[1] ?? 'unknown'
    if (!['ubuntu', 'debian'].includes(distro)) {
      throw new ProvisionError('unsupported_distro', `Unsupported distribution: ${distro}`)
    }
    ctx.store.setStep(row.id, steps, 'detect', 'completed', `${distro} ${arch}`)

    ctx.store.setStep(row.id, steps, 'systemd', 'running')
    const systemd = await ssh.run('systemctl --version')
    if (systemd.code !== 0) throw new ProvisionError('systemd_missing', 'systemd is not available')
    ctx.store.setStep(row.id, steps, 'systemd', 'completed')

    ctx.store.setStep(row.id, steps, 'privileges', 'running')
    const sudo = username === 'root' ? await ssh.run('true') : await ssh.run('sudo -n true')
    if (sudo.code !== 0) {
      throw new ProvisionError('no_privileges', 'Passwordless sudo or root access is required')
    }
    ctx.store.setStep(row.id, steps, 'privileges', 'completed')

    ctx.store.setStep(row.id, steps, 'artifact', 'running')
    const release = ctx.db
      .select()
      .from(agentReleases)
      .where(
        and(
          eq(agentReleases.platform, 'linux'),
          eq(agentReleases.arch, arch),
          eq(agentReleases.channel, 'stable'),
          eq(agentReleases.protocolVersion, 1),
        ),
      )
      .orderBy(desc(agentReleases.buildTimestamp))
      .limit(1)
      .get()
    if (!release)
      throw new ProvisionError('artifact_missing', `No agent release is available for ${arch}`)
    const artifact = readFileSync(release.artifactPath)
    const checksum = createHash('sha256').update(artifact).digest('hex')
    if (checksum !== release.checksum) {
      throw new ProvisionError(
        'artifact_invalid',
        'Agent artifact checksum does not match the release manifest',
      )
    }
    ctx.db
      .update(provisioningJobs)
      .set({ releaseId: release.id })
      .where(eq(provisioningJobs.id, row.id))
      .run()
    ctx.store.setStep(row.id, steps, 'artifact', 'completed', `${release.version} ${arch}`)

    ctx.store.setStep(row.id, steps, 'identity', 'running')
    const sudoPrefix = username === 'root' ? '' : 'sudo -n '
    const user = await ssh.run(
      `${sudoPrefix}sh -c 'id -u monitoring-agent >/dev/null 2>&1 || useradd --system --home-dir /var/lib/monitoring-agent --create-home --shell /usr/sbin/nologin monitoring-agent'`,
    )
    if (user.code !== 0)
      throw new ProvisionError('user_failed', 'Unable to create monitoring user', user.stderr)
    const dir = await ssh.run(
      `${sudoPrefix}install -d -o monitoring-agent -g monitoring-agent -m 0750 /var/lib/monitoring-agent && ${sudoPrefix}install -d -o monitoring-agent -g monitoring-agent -m 0700 /etc/monitoring-agent`,
    )
    if (dir.code !== 0)
      throw new ProvisionError('directory_failed', 'Unable to create agent directories', dir.stderr)
    ctx.store.setStep(row.id, steps, 'identity', 'completed')

    ctx.store.setStep(row.id, steps, 'install', 'running')
    const token = ctx.enrollment.createToken({
      label: `ssh provisioning ${row.id}`,
      ttlSeconds: 3600,
      autoApprove: true,
      machineId,
      kind: 'enroll',
      createdBy: row.requestedBy,
    })
    const temporary = `/tmp/monitoring-agent-${row.id}`
    const upload = await ssh.run(`cat > ${temporary}`, artifact, 120_000)
    if (upload.code !== 0)
      throw new ProvisionError('upload_failed', 'Unable to upload agent artifact', upload.stderr)
    const install = await ssh.run(
      `${sudoPrefix}install -m 0755 -o root -g root ${temporary} /usr/local/bin/monitoring-agent && rm -f ${temporary}`,
    )
    if (install.code !== 0)
      throw new ProvisionError('install_failed', 'Unable to install agent binary', install.stderr)
    ctx.store.setStep(row.id, steps, 'install', 'completed')

    ctx.store.setStep(row.id, steps, 'configure', 'running')
    const agentConfig = JSON.stringify(
      {
        serverUrl: ctx.config.agentPublicUrl,
        machineId,
        enrollmentToken: token.token,
        dataDir: '/var/lib/monitoring-agent',
        dockerEnabled: false,
        updatesEnabled: true,
      },
      null,
      2,
    )
    const writeConfig = await ssh.run(
      `${sudoPrefix}tee /etc/monitoring-agent/agent.json >/dev/null && ${sudoPrefix}chown monitoring-agent:monitoring-agent /etc/monitoring-agent/agent.json && ${sudoPrefix}chmod 0600 /etc/monitoring-agent/agent.json`,
      Buffer.from(agentConfig),
    )
    if (writeConfig.code !== 0)
      throw new ProvisionError('config_failed', 'Unable to write agent configuration')
    ctx.store.setStep(row.id, steps, 'configure', 'completed')

    ctx.store.setStep(row.id, steps, 'service', 'running')
    const unit = systemdUnit()
    const writeUnit = await ssh.run(
      `${sudoPrefix}tee /etc/systemd/system/monitoring-agent.service >/dev/null`,
      Buffer.from(unit),
    )
    if (writeUnit.code !== 0)
      throw new ProvisionError('unit_failed', 'Unable to write systemd unit')
    const helperDir = await ssh.run(
      `${sudoPrefix}install -d -o root -g root -m 0755 /usr/local/lib/rackonte-agent`,
    )
    if (helperDir.code !== 0)
      throw new ProvisionError('unit_failed', 'Unable to prepare uninstall helper directory')
    const writeHelper = await ssh.run(
      `${sudoPrefix}tee ${AGENT_UNINSTALL_HELPER_PATH} >/dev/null && ${sudoPrefix}chmod 0755 ${AGENT_UNINSTALL_HELPER_PATH}`,
      Buffer.from(uninstallHelperScript()),
    )
    if (writeHelper.code !== 0)
      throw new ProvisionError('unit_failed', 'Unable to write agent uninstall helper')
    const writeUninstallService = await ssh.run(
      `${sudoPrefix}tee ${AGENT_UNINSTALL_SERVICE_PATH} >/dev/null`,
      Buffer.from(uninstallServiceUnit()),
    )
    if (writeUninstallService.code !== 0)
      throw new ProvisionError('unit_failed', 'Unable to write uninstall service unit')
    const writeUninstallPath = await ssh.run(
      `${sudoPrefix}tee ${AGENT_UNINSTALL_PATH_UNIT_PATH} >/dev/null`,
      Buffer.from(uninstallPathUnit()),
    )
    if (writeUninstallPath.code !== 0)
      throw new ProvisionError('unit_failed', 'Unable to write uninstall path unit')
    const enable = await ssh.run(
      `${sudoPrefix}systemctl daemon-reload && ${sudoPrefix}systemctl enable --now monitoring-agent.service rackonte-agent-uninstall.path`,
    )
    if (enable.code !== 0)
      throw new ProvisionError('start_failed', 'Unable to start agent service', enable.stderr)
    ctx.store.setStep(row.id, steps, 'service', 'completed')

    ctx.store.setStep(row.id, steps, 'enroll', 'running')
    const enrolledAt = Date.now()
    let credentialSeen = false
    for (let attempt = 0; attempt < 45; attempt += 1) {
      ctx.store.ensureNotCancelled(row)
      const used = ctx.db
        .select({ id: telemetrySnapshots.id })
        .from(telemetrySnapshots)
        .where(
          and(
            eq(telemetrySnapshots.machineId, machineId),
            sql`${telemetrySnapshots.receivedAt} >= ${enrolledAt}`,
          ),
        )
        .get()
      if (used) {
        credentialSeen = true
        break
      }
      await Bun.sleep(2_000)
    }
    if (!credentialSeen) {
      throw new ProvisionError('enrollment_timeout', 'The agent did not enroll and send telemetry')
    }
    ctx.store.setStep(row.id, steps, 'enroll', 'completed')

    ctx.store.setStep(row.id, steps, 'telemetry', 'completed', 'First snapshot received')
    ctx.db
      .update(machines)
      .set({ monitoringEnabled: true, updatedAt: Date.now() })
      .where(eq(machines.id, machineId))
      .run()
    ctx.store.succeed(row.id, steps)
  } catch (error) {
    const provision = error instanceof ProvisionError ? error : null
    const message = provision?.message ?? (error as Error).message
    ctx.store.fail(row.id, steps, message, provision?.detail)
  }
}
