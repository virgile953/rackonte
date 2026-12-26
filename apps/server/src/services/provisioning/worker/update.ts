import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  agentReleases,
  agentSessions,
  machines,
  rollouts,
  telemetrySnapshots,
} from '@monitoring/database'
import { and, desc, eq, gte, isNull } from 'drizzle-orm'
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

export async function runUpdate(
  ctx: ProvisioningWorkerContext,
  row: ProvisioningJobRow,
): Promise<void> {
  const steps = (Array.isArray(row.steps) ? row.steps : []) as Step[]
  let modified = false
  let previousVersion: string | null = null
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
    if (!ctx.service.isAllowedHost(host)) {
      throw new ProvisionError('host_not_allowed', 'SSH host is not in PROVISIONING_ALLOWED_HOSTS')
    }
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
        'SSH agent updates are supported only for Linux machines',
      )
    }
    if (
      !machine.managementEnabled ||
      !machine.sshHost ||
      !machine.sshPort ||
      !machine.sshUsername ||
      !machine.sshCredentialRef ||
      !machine.sshHostKeyFingerprint
    ) {
      throw new ProvisionError(
        'management_disabled',
        'Remote management was disabled or changed after this update was queued',
      )
    }
    if (
      row.host !== machine.sshHost ||
      row.port !== machine.sshPort ||
      row.username !== machine.sshUsername ||
      row.credentialRef !== machine.sshCredentialRef ||
      row.hostKeyFingerprint !== machine.sshHostKeyFingerprint
    ) {
      throw new ProvisionError(
        'management_changed',
        'SSH management configuration changed after queueing',
      )
    }
    if (
      !ctx.service.isFingerprintApproved(
        machine.sshHost,
        machine.sshPort,
        machine.sshHostKeyFingerprint,
      )
    ) {
      throw new ProvisionError('host_key_not_approved', 'SSH host key is no longer approved')
    }
    const ssh = ctx.ssh(ctx.config, row, { host, port, username, credentialRef })
    const sudoPrefix = username === 'root' ? '' : 'sudo -n '
    previousVersion =
      ctx.db
        .select({ agentVersion: machines.agentVersion })
        .from(machines)
        .where(eq(machines.id, machineId))
        .get()?.agentVersion ?? null

    ctx.store.setStep(row.id, steps, 'connect', 'running')
    const connect = await ssh.run('true')
    if (connect.code !== 0) throw new ProvisionError('ssh_failed', 'SSH connection failed')
    ctx.store.setStep(row.id, steps, 'connect', 'completed')

    ctx.store.setStep(row.id, steps, 'preflight', 'running')
    const release = row.releaseId
      ? ctx.db.select().from(agentReleases).where(eq(agentReleases.id, row.releaseId)).get()
      : null
    if (!release) throw new ProvisionError('release_missing', 'Agent release not found')
    if (release.platform !== 'linux') {
      throw new ProvisionError('unsupported_platform', 'SSH updates require a Linux agent release')
    }
    if (row.rolloutId) {
      const rollout = ctx.db.select().from(rollouts).where(eq(rollouts.id, row.rolloutId)).get()
      if (rollout?.options.grouped) {
        const expected = (
          rollout.options.artifacts as Array<{
            id: string
            checksum: string
            architecture: string
            platform?: string
          }>
        ).find((a) => a.id === release.id)
        const installed = rollout.options.installed as Record<string, string>
        if (
          expected?.checksum !== release.checksum ||
          expected.architecture !== release.arch ||
          (expected.platform !== undefined && expected.platform !== release.platform) ||
          installed[machineId] !== machine.agentVersion
        )
          throw new ProvisionError(
            'artifact_invalid',
            'Deployment state changed. Re-preview the selected machines.',
          )
      }
    }
    const remoteArch = await ssh.run('uname -m')
    const architecture =
      remoteArch.stdout.trim() === 'aarch64'
        ? 'arm64'
        : remoteArch.stdout.trim() === 'x86_64'
          ? 'amd64'
          : ''
    if (architecture !== release.arch) {
      throw new ProvisionError(
        'architecture_mismatch',
        `Machine reports ${remoteArch.stdout.trim() || 'unknown'} but the release is ${release.arch}`,
      )
    }
    const systemd = await ssh.run('systemctl --version >/dev/null 2>&1')
    if (systemd.code !== 0) throw new ProvisionError('systemd_missing', 'systemd is unavailable')
    if (username !== 'root') {
      const sudo = await ssh.run('sudo -n true')
      if (sudo.code !== 0)
        throw new ProvisionError('sudo_unavailable', 'Passwordless sudo is unavailable')
    }
    const disk = await ssh.run('df -Pk /usr/local/bin | tail -1')
    const availableKb = Number.parseInt(disk.stdout.trim().split(/\s+/)[3] ?? '0', 10)
    if (!Number.isFinite(availableKb) || availableKb * 1024 < release.sizeBytes * 2 + 10_000_000) {
      throw new ProvisionError('disk_space', 'Insufficient disk space for the agent update')
    }
    const installed = await ssh.run('test -x /usr/local/bin/monitoring-agent')
    if (installed.code !== 0)
      throw new ProvisionError('agent_missing', 'Agent binary is not installed')
    ctx.store.setStep(row.id, steps, 'preflight', 'completed')

    ctx.store.setStep(row.id, steps, 'artifact', 'running')
    const artifact = readFileSync(release.artifactPath)
    const checksum = createHash('sha256').update(artifact).digest('hex')
    if (checksum !== release.checksum) {
      throw new ProvisionError(
        'artifact_invalid',
        'Agent artifact checksum does not match the release manifest',
      )
    }
    ctx.store.setStep(row.id, steps, 'artifact', 'completed')

    ctx.store.setStep(row.id, steps, 'transfer', 'running')
    const temporary = `/tmp/monitoring-agent-update-${row.id}`
    const upload = await ssh.run(`cat > ${temporary}`, artifact, 120_000)
    if (upload.code !== 0)
      throw new ProvisionError('upload_failed', 'Unable to upload agent artifact')
    const remoteChecksum = await ssh.run(`sha256sum ${temporary}`)
    if (remoteChecksum.code !== 0 || !remoteChecksum.stdout.startsWith(checksum)) {
      await ssh.run(`rm -f ${temporary}`)
      throw new ProvisionError('transfer_invalid', 'Transferred artifact checksum did not match')
    }
    ctx.store.setStep(row.id, steps, 'transfer', 'completed')

    ctx.store.setStep(row.id, steps, 'backup', 'running')
    const backup = await ssh.run(
      `${sudoPrefix}cp -p /usr/local/bin/monitoring-agent /usr/local/bin/monitoring-agent.previous`,
    )
    if (backup.code !== 0)
      throw new ProvisionError('backup_failed', 'Unable to preserve the current agent binary')
    ctx.store.setStep(row.id, steps, 'backup', 'completed')

    ctx.store.setStep(row.id, steps, 'install', 'running')
    const install = await ssh.run(
      `${sudoPrefix}chmod 0755 ${temporary} && ${sudoPrefix}mv ${temporary} /usr/local/bin/.monitoring-agent.new && ${sudoPrefix}mv /usr/local/bin/.monitoring-agent.new /usr/local/bin/monitoring-agent`,
    )
    if (install.code !== 0)
      throw new ProvisionError('install_failed', 'Unable to install new agent binary')
    modified = true
    ctx.store.setStep(row.id, steps, 'install', 'completed')

    ctx.store.setStep(row.id, steps, 'restart', 'running')
    // Capture the cutoff before the service starts so a fast agent cannot
    // establish its new session between the restart and this timestamp.
    const restartedAt = Date.now()
    const restart = await ssh.run(`${sudoPrefix}systemctl restart monitoring-agent.service`)
    if (restart.code !== 0)
      throw new ProvisionError('restart_failed', 'Unable to restart agent service')
    const healthy = await ssh.run(`${sudoPrefix}systemctl is-active monitoring-agent.service`)
    if (healthy.stdout.trim() !== 'active') {
      throw new ProvisionError('service_unhealthy', 'monitoring-agent.service is not active')
    }
    ctx.store.setStep(row.id, steps, 'restart', 'completed')

    ctx.store.setStep(row.id, steps, 'verify', 'running')
    const verified = await verifyAgentSession(ctx, machineId, release.version, restartedAt)
    if (!verified) {
      throw new ProvisionError(
        'verify_failed',
        'Updated agent did not establish a new authenticated session with fresh telemetry',
      )
    }
    ctx.db
      .update(machines)
      .set({
        agentPreviousVersion: previousVersion,
        agentUpdateAvailable: false,
        updatedAt: Date.now(),
      })
      .where(eq(machines.id, machineId))
      .run()
    ctx.store.setStep(row.id, steps, 'verify', 'completed', `Agent ${release.version} reconnected`)
    ctx.store.succeed(row.id, steps)
  } catch (error) {
    const message = error instanceof ProvisionError ? error.message : (error as Error).message
    if (modified) {
      ctx.store.setStep(row.id, steps, 'rollback', 'running')
      try {
        const host = row.host as string
        const port = row.port as number
        const username = row.username as string
        const credentialRef = row.credentialRef as string
        const machineId = row.machineId as string
        const ssh = ctx.ssh(ctx.config, row, { host, port, username, credentialRef })
        const sudoPrefix = username === 'root' ? '' : 'sudo -n '
        // Same cutoff rule as the forward path: the rollback session must
        // begin after this point, not during the SSH round trip.
        const rollbackAt = Date.now()
        const restore = await ssh.run(
          `${sudoPrefix}mv /usr/local/bin/monitoring-agent.previous /usr/local/bin/monitoring-agent && ${sudoPrefix}systemctl restart monitoring-agent.service`,
          undefined,
          90_000,
        )
        let rollbackVerified = false
        if (restore.code === 0 && previousVersion) {
          rollbackVerified = await verifyAgentSession(ctx, machineId, previousVersion, rollbackAt)
        }
        if (rollbackVerified) {
          ctx.store.setStep(
            row.id,
            steps,
            'rollback',
            'completed',
            `Restored agent ${previousVersion}`,
          )
          ctx.db
            .update(machines)
            .set({ agentPreviousVersion: null, updatedAt: Date.now() })
            .where(eq(machines.id, machineId))
            .run()
          ctx.store.fail(
            row.id,
            steps,
            `Update failed and rollback succeeded: ${message}`,
            'The previous verified agent reconnected and sent fresh telemetry.',
          )
          return
        }
      } catch (rollbackError) {
        ctx.logger.error('provisioning.rollback.failed', {
          jobId: row.id,
          error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        })
      }
      ctx.store.setStep(
        row.id,
        steps,
        'rollback',
        'failed',
        'Previous agent did not establish a verified session',
      )
      ctx.store.fail(
        row.id,
        steps,
        `Update failed and rollback could not be verified: ${message}`,
        'Manual intervention may be required. Run the agent installer or inspect monitoring-agent.service over SSH.',
      )
      return
    }
    ctx.store.fail(
      row.id,
      steps,
      message,
      error instanceof ProvisionError ? error.detail : undefined,
    )
  }
}

async function verifyAgentSession(
  ctx: ProvisioningWorkerContext,
  machineId: string,
  expectedVersion: string,
  since: number,
): Promise<boolean> {
  for (let attempt = 0; attempt < 45; attempt += 1) {
    await Bun.sleep(2_000)
    const machine = ctx.db
      .select({
        agentVersion: machines.agentVersion,
        lastHeartbeatAt: machines.lastHeartbeatAt,
        status: machines.status,
      })
      .from(machines)
      .where(eq(machines.id, machineId))
      .get()
    const session = ctx.db
      .select({ id: agentSessions.id, startedAt: agentSessions.startedAt })
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.machineId, machineId),
          gte(agentSessions.startedAt, since),
          isNull(agentSessions.endedAt),
        ),
      )
      .orderBy(desc(agentSessions.startedAt))
      .get()
    const telemetry = ctx.db
      .select({ id: telemetrySnapshots.id })
      .from(telemetrySnapshots)
      .where(
        and(eq(telemetrySnapshots.machineId, machineId), gte(telemetrySnapshots.receivedAt, since)),
      )
      .get()
    if (
      machine?.agentVersion === expectedVersion &&
      machine.status === 'online' &&
      (machine.lastHeartbeatAt ?? 0) >= since &&
      session &&
      telemetry
    ) {
      return true
    }
  }
  return false
}
