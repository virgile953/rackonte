import type { AppDatabase } from '@monitoring/database'
import type { AppConfig } from '../../../config.ts'
import type { EventBus } from '../../../events.ts'
import type { Logger } from '../../../logger.ts'
import type { EnrollmentService } from '../../enrollment.ts'
import type { ProvisioningService } from '../../provisioning.ts'
import { cleanupOrphanedUploads, runKeyJob, syncProvisioningKeys } from '../keys.ts'
import type { ProvisioningWorkerContext } from './context.ts'
import { runInstall } from './install.ts'
import { ProvisioningJobStore } from './job-store.ts'
import { runOperation } from './operation.ts'
import { createSshRunner } from './ssh-runner.ts'
import { runUpdate } from './update.ts'

export class ProvisioningWorker {
  private timer: ReturnType<typeof setInterval> | null = null
  private busy = false
  private readonly store: ProvisioningJobStore
  private readonly context: ProvisioningWorkerContext

  constructor(
    db: AppDatabase,
    config: AppConfig,
    enrollment: EnrollmentService,
    service: ProvisioningService,
    bus: EventBus,
    private readonly logger: Logger,
  ) {
    this.store = new ProvisioningJobStore(db, bus, logger)
    this.context = {
      db,
      config,
      enrollment,
      service,
      store: this.store,
      logger,
      ssh: createSshRunner,
    }
  }

  start(): void {
    this.recoverInterrupted()
    if (this.context.config.managementEnabled && !this.context.config.demoMode) {
      try {
        cleanupOrphanedUploads(this.context.db, this.context.config)
        syncProvisioningKeys(this.context.db, this.context.config)
      } catch (error) {
        this.logger.warn('provisioning.keys.sync_failed', { error: String(error) })
      }
    }
    void this.context.service.refreshDiscoveredHosts(true)
    this.timer = setInterval(() => void this.tick(), 5_000)
    this.logger.info('provisioning.worker.started')
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  recoverInterrupted(): void {
    this.store.recoverInterrupted()
  }

  private async tick(): Promise<void> {
    const now = Date.now()
    if (this.busy || !this.context.config.managementEnabled || this.context.config.demoMode) return
    this.busy = true
    try {
      try {
        await this.context.service.refreshDiscoveredHosts()
      } catch (error) {
        this.logger.warn('provisioning.tailscale.refresh_failed', { error: String(error) })
      }
      try {
        syncProvisioningKeys(this.context.db, this.context.config)
      } catch (error) {
        this.logger.warn('provisioning.keys.sync_failed', { error: String(error) })
      }
      const fresh = this.store.claim(now)
      if (!fresh) return
      if (fresh.type === 'install') await runInstall(this.context, fresh)
      else if (fresh.type === 'update') await runUpdate(this.context, fresh)
      else if (fresh.type === 'operation') await runOperation(this.context, fresh)
      else if (fresh.type === 'key') await runKeyJob(this.context, fresh)
      else this.store.fail(fresh.id, null, 'Unsupported job type')
    } catch (error) {
      this.logger.error('provisioning.worker.tick_failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      this.busy = false
    }
  }
}
