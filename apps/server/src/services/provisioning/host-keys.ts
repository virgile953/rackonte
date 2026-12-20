import type { AppDatabase } from '@monitoring/database'
import { machines, sshHostKeys } from '@monitoring/database'
import { and, desc, eq } from 'drizzle-orm'
import type { AppConfig } from '../../config.ts'
import { changesOf } from '../../db-utils.ts'
import type { EventBus } from '../../events.ts'
import type { Logger } from '../../logger.ts'
import { fingerprintOf, runCommand } from '../../modules/provisioning/ssh.ts'
import { isValidHost } from '../../modules/provisioning/validation.ts'
import { ProvisioningError } from './errors.ts'
import { assertProvisioningEnabled, isAllowedHost } from './target-policy.ts'

export class ProvisioningHostKeys {
  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly bus: EventBus,
    private readonly logger: Logger,
    private readonly discoveredHost?: (host: string) => boolean,
  ) {}

  async scanHost(
    host: string,
    port: number,
  ): Promise<Array<{ keyType: string; fingerprint: string; publicKey: string }>> {
    assertProvisioningEnabled(this.config)
    if (!isValidHost(host)) throw new ProvisioningError('invalid_host', 'Invalid SSH host')
    if (!isAllowedHost(this.config, host, this.discoveredHost)) {
      throw new ProvisioningError(
        'host_not_allowed',
        'SSH host is not in PROVISIONING_ALLOWED_HOSTS',
        403,
      )
    }
    const result = await runCommand(['ssh-keyscan', '-T', '8', '-p', String(port), host], 15_000)
    if (result.code !== 0 || !result.stdout.trim()) {
      throw new ProvisioningError('scan_failed', 'Unable to retrieve the SSH host key', 422)
    }
    const keys: Array<{ keyType: string; fingerprint: string; publicKey: string }> = []
    for (const line of result.stdout.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const parts = trimmed.split(/\s+/)
      if (parts.length < 3) continue
      const keyType = parts[1] ?? ''
      const publicKey = parts[2] ?? ''
      if (!keyType || !publicKey) continue
      const fingerprint = fingerprintOf(publicKey)
      keys.push({ keyType, fingerprint, publicKey })
      this.db
        .insert(sshHostKeys)
        .values({
          host,
          port,
          keyType,
          fingerprint,
          publicKey,
          status: 'pending',
          firstSeenAt: Date.now(),
        })
        .onConflictDoUpdate({
          target: [sshHostKeys.host, sshHostKeys.port, sshHostKeys.keyType],
          set: { fingerprint, publicKey },
        })
        .run()
    }
    return keys
  }

  listHostKeys() {
    return this.db.select().from(sshHostKeys).orderBy(desc(sshHostKeys.firstSeenAt)).all()
  }

  approveHostKey(host: string, port: number, keyType: string, actor: string): void {
    const result = this.db
      .update(sshHostKeys)
      .set({ status: 'approved', approvedAt: Date.now(), approvedBy: actor })
      .where(
        and(
          eq(sshHostKeys.host, host),
          eq(sshHostKeys.port, port),
          eq(sshHostKeys.keyType, keyType),
        ),
      )
      .run()
    if (changesOf(result) === 0) throw new ProvisioningError('not_found', 'Host key not found', 404)
    const approved = this.db
      .select()
      .from(sshHostKeys)
      .where(
        and(
          eq(sshHostKeys.host, host),
          eq(sshHostKeys.port, port),
          eq(sshHostKeys.keyType, keyType),
        ),
      )
      .get()
    if (approved) {
      const now = Date.now()
      const linked = this.db
        .select({ id: machines.id })
        .from(machines)
        .where(and(eq(machines.sshHost, host), eq(machines.sshPort, port)))
        .all()
      if (linked.length > 0) {
        this.db
          .update(machines)
          .set({
            sshHostKeyFingerprint: approved.fingerprint,
            hostKeyStatus: 'approved',
            updatedAt: now,
          })
          .where(and(eq(machines.sshHost, host), eq(machines.sshPort, port)))
          .run()
        for (const machine of linked) this.bus.emit('machine.changed', { machineId: machine.id })
      }
    }
    this.logger.info('provisioning.host_key.approved', { host, port, keyType, actor })
  }

  isFingerprintApproved(host: string, port: number, fingerprint: string): boolean {
    const row = this.db
      .select()
      .from(sshHostKeys)
      .where(
        and(
          eq(sshHostKeys.host, host),
          eq(sshHostKeys.port, port),
          eq(sshHostKeys.fingerprint, fingerprint),
          eq(sshHostKeys.status, 'approved'),
        ),
      )
      .get()
    return Boolean(row)
  }
}
