import { createHmac, randomBytes } from 'node:crypto'
import type { AppDatabase } from '@monitoring/database'
import {
  agentReleases,
  agentUpdateJobs,
  appSettings,
  machines,
  provisioningJobs,
} from '@monitoring/database'
import type {
  AgentUpdateRowDTO,
  ArtifactDownloadDTO,
  ReleaseDownloadResultDTO,
  ReleaseVerificationResultDTO,
  ServerUpdateSummaryDTO,
  SoftwareUpdateOverviewDTO,
  SoftwareUpdateReleaseDTO,
  UpdatePreferencesDTO,
  UpdatePreferencesPatch,
  UpdateSettingsPatch,
} from '@monitoring/protocol'
import type {
  ReleaseArchitecture,
  ReleaseCatalogEntry,
  ReleasePlatform,
} from '@monitoring/shared/releases.ts'
import { channelAccepts, compareSemVer, type ReleaseChannel } from '@monitoring/shared/semver.ts'
import { desc, eq, inArray } from 'drizzle-orm'
import { getServerBuildInfo } from '../../build-info.ts'
import type { AppConfig } from '../../config.ts'
import type { Logger } from '../../logger.ts'
import {
  AGENT_UPDATE_ACTIVE_STATES,
  isAgentUpdateCapableMachine,
} from '../agent-updates/eligibility.ts'
import type { AuditService } from '../audit.ts'
import { resolvePlatform } from '../platform.ts'
import type { ProvisioningService } from '../provisioning.ts'
import type { AgentReleaseService } from '../releases.ts'
import { reconcileNotifications } from '../server-updates/notifications.ts'
import {
  type ArtifactAvailability,
  isUpdateAvailableState,
  normalizeArchitecture,
  resolveAgentAvailability,
  resolveDeploymentEligibility,
  resolveServerAvailability,
} from './compatibility.ts'
import { SoftwareUpdateDiscoveryService } from './discovery.ts'
import { ArtifactCacheService } from './downloads.ts'
import { SoftwareUpdateError } from './errors.ts'
import { SoftwareUpdateSettingsService } from './settings.ts'

export class SoftwareUpdatesService {
  readonly settings: SoftwareUpdateSettingsService
  readonly cache: ArtifactCacheService
  readonly discovery: SoftwareUpdateDiscoveryService
  private timer: ReturnType<typeof setInterval> | null = null
  private started = false
  private readonly previewKey = randomBytes(32)

  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly releases: AgentReleaseService,
    private readonly audit: AuditService,
    private readonly logger: Logger,
    private readonly provisioning: ProvisioningService,
    options: { createCacheDirectories?: boolean } = {},
  ) {
    this.settings = new SoftwareUpdateSettingsService(db, config, logger)
    this.cache = new ArtifactCacheService(
      db,
      config,
      logger,
      (row) => {
        const entry = this.findCatalogEntry(row.component, row.version)
        if (row.platform !== 'linux' && row.platform !== 'windows') return
        const platform: ReleasePlatform = row.platform
        if (
          !entry ||
          !row.cachePath ||
          !entry.artifacts.some(
            (a) =>
              a.platform === platform &&
              a.architecture === row.architecture &&
              a.checksum === row.checksum &&
              a.sizeBytes === row.sizeBytes,
          )
        )
          return
        const architecture = row.architecture
        if (architecture !== 'amd64' && architecture !== 'arm64') return
        this.releases.registerVerifiedArtifact({
          version: row.version,
          arch: architecture,
          platform,
          checksum: row.checksum,
          sizeBytes: row.sizeBytes,
          protocolVersion: entry.protocolRange?.maximum ?? 1,
          buildTimestamp: entry.publishedAt,
          notes: entry.notes,
          channel: entry.channel,
          artifactFile: row.artifactName,
          artifactPath: row.cachePath,
        })
      },
      {
        createDirectories: options.createCacheDirectories,
        isArtifactVerified: (input) => this.releases.isArtifactVerified(input),
      },
    )
    this.discovery = new SoftwareUpdateDiscoveryService(
      db,
      config,
      this.settings,
      this.cache,
      releases,
      logger,
    )
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.settings.ensureRow()
    this.cache.start()
    if (this.config.demoMode) {
      this.discovery.ensureDemoData()
      return
    }
    this.timer = setInterval(() => this.tick(), 60_000)
    this.timer.unref?.()
    // Scheduled discovery never blocks startup or any request path.
    const initial = setTimeout(() => void this.tick(), 2_000)
    initial.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.cache.stop()
  }

  private async tick(): Promise<void> {
    if (!this.started || this.config.demoMode) return
    if (this.config.updateNotificationDestinations?.length) {
      try {
        const result = resolveServerAvailability({
          installedVersion: getServerBuildInfo().version,
          channel: this.settings.dto().serverChannel,
          entries: this.allEntries(),
        })
        const settings = this.settings.dto()
        const agentAvailable = this.allEntries()
          .filter(
            (entry) =>
              entry.component === 'agent' &&
              !entry.revokedAt &&
              entry.channel === settings.agentChannel,
          )
          .filter((entry) =>
            this.db
              .select()
              .from(machines)
              .all()
              .some((machine) => {
                const resolution = resolveAgentAvailability({
                  installedVersion: machine.agentVersion,
                  channel: settings.agentChannel,
                  architecture: machine.architecture,
                  os: machine.os,
                  platform: resolvePlatform({
                    platform: machine.platform,
                    os: machine.os,
                    capabilities: machine.capabilities,
                  }),
                  protocolVersion: machine.protocolVersion,
                  installedServerVersion: getServerBuildInfo().version,
                  entries: [entry],
                  artifactAvailability: () => 'not_downloaded',
                })
                return (
                  resolution.state === 'update_available' ||
                  resolution.state === 'artifact_not_downloaded'
                )
              }),
          )
          .map((entry) => entry.version)
        await reconcileNotifications(
          this.db,
          this.config,
          result.state === 'update_available' ? result.availableVersion : null,
          undefined,
          [...new Set(agentAvailable)],
        )
      } catch {
        this.logger.warn('software_updates.notification_sync_failed', {})
      }
    }
    if (!this.started) return
    try {
      const row = this.settings.ensureRow()
      const effective = this.settings.effective()
      if (
        !row.enabled ||
        !row.automaticChecks ||
        effective.effectiveSource === 'offline' ||
        effective.effectiveSource === 'local'
      ) {
        return
      }
      if (row.nextCheckAt && row.nextCheckAt > Date.now()) return
      await this.checkNow({ manual: false })
    } catch (error) {
      this.logger.warn('software_updates.scheduled_check_failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private allEntries(): ReleaseCatalogEntry[] {
    const current = this.discovery.listStoredEntries()
    if (this.config.demoMode || !current.length) {
      const activeSource = this.discovery.currentSourceId()
      if (activeSource !== 'local') {
        const local = this.discovery.listStoredEntries('local')
        if (local.length) return local
      }
      return current
    }
    const local = this.discovery.listStoredEntries('local')
    const seen = new Set(current.map((entry) => `${entry.component}:${entry.version}`))
    return [
      ...current,
      ...local.filter((entry) => !seen.has(`${entry.component}:${entry.version}`)),
    ]
  }

  private findCatalogEntry(component: string, version: string): ReleaseCatalogEntry | null {
    return (
      this.allEntries().find(
        (entry) => entry.component === component && entry.version === version,
      ) ?? null
    )
  }

  private artifactAvailability(
    entry: ReleaseCatalogEntry,
    platform: ReleasePlatform,
    architecture: 'amd64' | 'arm64',
    downloads: ArtifactDownloadDTO[],
    inventory: (typeof agentReleases.$inferSelect)[],
  ): ArtifactAvailability {
    const artifact = entry.artifacts.find(
      (item) => item.platform === platform && item.architecture === architecture,
    )
    if (!artifact) return 'absent'
    const row = downloads.find(
      (item) =>
        item.component === 'agent' &&
        item.version === entry.version &&
        item.platform === platform &&
        item.architecture === architecture &&
        item.checksum === artifact.checksum,
    )
    if (row?.status !== 'ready') {
      const local = inventory.find(
        (r) =>
          r.version === entry.version &&
          r.platform === platform &&
          r.arch === architecture &&
          r.checksum === artifact.checksum &&
          r.sizeBytes === artifact.sizeBytes,
      )
      if (local && this.releases.isArtifactVerified(local)) return 'ready'
    }
    if (!row) return 'not_downloaded'
    if (row.status === 'ready') return row.filePresent ? 'ready' : 'verification_failed'
    if (row.status === 'failed') {
      return /checksum|verification|integrity|size|modified/i.test(row.error ?? '')
        ? 'verification_failed'
        : 'failed'
    }
    return 'not_downloaded'
  }

  private releaseDto(
    entry: ReleaseCatalogEntry,
    downloads: ArtifactDownloadDTO[],
    sourceName: string,
    installedServerVersion: string,
    serverChannel: ReleaseChannel,
  ): SoftwareUpdateReleaseDTO {
    const artifacts = entry.artifacts.map((artifact) => {
      const match = downloads.find(
        (item) =>
          item.component === entry.component &&
          item.version === entry.version &&
          item.platform === artifact.platform &&
          item.architecture === artifact.architecture &&
          item.checksum === artifact.checksum,
      )
      if (match) return match
      return {
        id: `${entry.component}:${entry.version}:${artifact.platform}:${artifact.architecture}:${artifact.checksum}`,
        sourceId: 'catalog',
        component: entry.component,
        version: entry.version,
        channel: entry.channel,
        releaseId: entry.releaseId,
        platform: artifact.platform,
        architecture: artifact.architecture,
        artifactName: artifact.name,
        checksum: artifact.checksum,
        sizeBytes: artifact.sizeBytes,
        url: artifact.url ?? null,
        status: 'available' as const,
        bytesDownloaded: 0,
        percent: 0,
        error: null,
        attempts: 0,
        pinned: false,
        operatorSupplied: false,
        filePresent: false,
        cacheFilePath: null,
        createdAt: entry.publishedAt,
        updatedAt: entry.publishedAt,
        completedAt: null,
      }
    })
    const serverState =
      entry.component === 'server' && channelAccepts(serverChannel, entry.channel)
        ? resolveServerAvailability({
            installedVersion: installedServerVersion,
            channel: serverChannel,
            entries: [entry],
          }).state
        : null
    const agentReady = entry.artifacts.some((artifact) => {
      const row = artifacts.find(
        (item) =>
          item.platform === artifact.platform &&
          item.architecture === artifact.architecture &&
          item.checksum === artifact.checksum,
      )
      return row?.status === 'ready' && row.filePresent
    })
    return {
      id: `${entry.component}:${entry.version}:${downloads.find((item) => item.version === entry.version)?.sourceId ?? 'catalog'}`,
      component: entry.component,
      version: entry.version,
      channel: entry.channel,
      sourceId: downloads.find((item) => item.version === entry.version)?.sourceId ?? 'catalog',
      sourceName,
      releaseId: entry.releaseId,
      publishedAt: entry.publishedAt,
      sourceRevision: entry.sourceRevision || null,
      notes: entry.notes,
      platforms: entry.platforms,
      architectures: entry.architectures,
      minimumServerVersion: entry.minimumServerVersion,
      protocolRange: entry.protocolRange,
      databaseMigration: entry.databaseMigration,
      upgradeNotes: entry.upgradeNotes,
      rollbackNotes: entry.rollbackNotes,
      verifiedAt: Math.max(0, ...artifacts.map((item) => item.updatedAt)),
      artifacts,
      rollbackAvailable: false,
      compatibility: {
        serverState,
        agentState: null,
        selectable: entry.component === 'agent' && agentReady,
      },
      catalog: entry,
    }
  }

  overview(): SoftwareUpdateOverviewDTO {
    const settings = this.settings.dto()
    const buildInfo = getServerBuildInfo()
    const entries = this.allEntries()
    const downloads = this.cache.list()
    const sourceName = this.config.demoMode
      ? 'Demonstration synthetic releases'
      : settings.sourceName

    const releases = entries
      .map((entry) =>
        this.releaseDto(entry, downloads, sourceName, buildInfo.version, settings.serverChannel),
      )
      .sort((a, b) => {
        if (a.component !== b.component) return a.component === 'server' ? -1 : 1
        return compareSemVer(b.version, a.version)
      })
    const serverResolution = resolveServerAvailability({
      installedVersion: buildInfo.version,
      channel: settings.serverChannel,
      entries,
    })
    const serverRelease = serverResolution.release
      ? (releases.find(
          (release) =>
            release.component === 'server' && release.version === serverResolution.release?.version,
        ) ?? null)
      : null
    const serverUpdate: ServerUpdateSummaryDTO = {
      installedVersion: buildInfo.version,
      installedChannel: settings.serverChannel,
      availableVersion: serverResolution.availableVersion,
      availableReleaseId: serverRelease?.releaseId ?? null,
      availableRelease: serverRelease,
      state: serverResolution.state,
      reasons: serverResolution.reasons,
      installationMethod: buildInfo.installationMethod,
      application: buildInfo.application,
      gitCommit: buildInfo.gitCommit,
      buildTimestamp: buildInfo.buildTimestamp,
      releaseId: buildInfo.releaseId,
      apiVersion: buildInfo.apiVersion,
      agentProtocol: buildInfo.agentProtocol,
      databaseMigration: buildInfo.databaseMigration,
      targetDatabaseMigration: serverRelease?.databaseMigration ?? null,
      development: buildInfo.development,
      verifiedOfficial: buildInfo.verifiedOfficial,
      backupRecommended:
        serverResolution.state === 'update_available' ||
        Boolean(
          serverRelease?.databaseMigration &&
            serverRelease.databaseMigration !== buildInfo.databaseMigration,
        ),
      operatorActions:
        serverResolution.state === 'update_available'
          ? [
              'Back up the SQLite database before upgrading.',
              'Review the target release notes, migration implications and rollback requirements.',
              'Use the approved coordinator or follow the manual instructions for this installation.',
            ]
          : [],
      rollbackNotes: serverRelease?.rollbackNotes ?? null,
      upgradeNotes: serverRelease?.upgradeNotes ?? null,
      releaseNotes: serverRelease?.notes ?? null,
      deploymentAdminUrl: this.config.deploymentAdminUrl ?? null,
    }

    const machineRows = this.db.select().from(machines).all()
    const activeJobs = this.db
      .select()
      .from(provisioningJobs)
      .where(inArray(provisioningJobs.status, ['queued', 'retrying', 'running', 'paused']))
      .all()
    const recentJobs = this.db
      .select()
      .from(provisioningJobs)
      .orderBy(desc(provisioningJobs.createdAt))
      .limit(500)
      .all()
    const activeAgentUpdateJobs = this.db
      .select()
      .from(agentUpdateJobs)
      .where(inArray(agentUpdateJobs.state, [...AGENT_UPDATE_ACTIVE_STATES]))
      .all()
    const recentAgentUpdateJobs = this.db
      .select()
      .from(agentUpdateJobs)
      .orderBy(desc(agentUpdateJobs.createdAt))
      .limit(500)
      .all()
    const verifiedReleases = this.db.select().from(agentReleases).all()
    const agentRows: AgentUpdateRowDTO[] = machineRows.map((machine) => {
      const platform = resolvePlatform({
        platform: machine.platform,
        os: machine.os,
        capabilities: machine.capabilities,
      })
      const resolution = resolveAgentAvailability({
        installedVersion: machine.agentVersion,
        channel: settings.agentChannel,
        architecture: machine.architecture,
        os: machine.os,
        platform,
        protocolVersion: machine.protocolVersion,
        installedServerVersion: buildInfo.version,
        entries,
        artifactAvailability: (entry, artifactPlatform, architecture) =>
          this.artifactAvailability(
            entry,
            artifactPlatform,
            architecture,
            downloads,
            verifiedReleases,
          ),
      })
      const architecture = normalizeArchitecture(machine.architecture)
      const artifactRow = resolution.release
        ? (downloads.find(
            (item) =>
              item.component === 'agent' &&
              item.version === resolution.release?.version &&
              item.platform === platform &&
              item.architecture === architecture,
          ) ?? null)
        : null
      const matchingRelease = resolution.release
        ? (verifiedReleases.find(
            (release) =>
              release.version === resolution.release?.version &&
              release.platform === platform &&
              release.arch === architecture,
          ) ?? null)
        : null
      const activeJob = activeJobs.find((job) => job.machineId === machine.id) ?? null
      const activeAgentUpdate =
        activeAgentUpdateJobs.find((job) => job.machineId === machine.id) ?? null
      const activeJobId = activeJob?.id ?? activeAgentUpdate?.id ?? null
      const activeJobStatus = activeJob?.status ?? activeAgentUpdate?.state ?? null
      const agentUpdateCapable = isAgentUpdateCapableMachine({
        capabilities: machine.capabilities,
        platform: machine.platform,
        os: machine.os,
        architecture: machine.architecture,
        protocolVersion: machine.protocolVersion,
      })
      const sshConfigured = Boolean(
        platform === 'linux' &&
          machine.managementEnabled &&
          machine.sshHost &&
          machine.sshUsername &&
          machine.sshCredentialRef &&
          machine.sshHostKeyFingerprint &&
          machine.sshPort &&
          this.provisioning.isAllowedHost(machine.sshHost) &&
          this.provisioning.isFingerprintApproved(
            machine.sshHost,
            machine.sshPort,
            machine.sshHostKeyFingerprint,
          ),
      )
      const artifactReady = Boolean(
        matchingRelease &&
          matchingRelease.protocolVersion === machine.protocolVersion &&
          resolution.release?.artifacts.some(
            (a) =>
              a.platform === platform &&
              a.architecture === architecture &&
              a.checksum === matchingRelease.checksum &&
              a.sizeBytes === matchingRelease.sizeBytes,
          ) &&
          (this.releases.isArtifactVerified(matchingRelease) ||
            this.releases.verifyArtifact(matchingRelease)),
      )
      const eligibility = resolveDeploymentEligibility({
        operatingMode: this.config.operatingMode,
        provisioningEnabled: this.config.provisioningEnabled,
        managementEnabled: this.config.managementEnabled && machine.managementEnabled,
        sshConfigured,
        online: machine.status === 'online' || machine.status === 'degraded',
        activeJobStatus,
        artifactReady,
        compatible: resolution.compatible && resolution.state === 'update_available',
        demoMode: this.config.demoMode,
        platform,
        agentUpdateCapable,
      })
      return {
        machineId: machine.id,
        displayName: machine.displayName,
        hostname: machine.hostname,
        os: machine.os,
        platform,
        architecture: machine.architecture,
        installedVersion: machine.agentVersion,
        latestVersion: resolution.latestVersion ?? resolution.availableVersion,
        blockers: resolution.reasons,
        previousVersion: machine.agentPreviousVersion,
        rollbackStatus: (() => {
          const previous = machine.agentPreviousVersion
          if (!previous) return 'Previous release unknown'
          if (
            !machine.agentVersion ||
            !architecture ||
            !resolution.release ||
            !machine.protocolVersion
          )
            return 'Unavailable'
          const prior = entries.find(
            (e) =>
              e.component === 'agent' &&
              e.version === previous &&
              e.platforms.includes(platform) &&
              e.architectures.includes(architecture) &&
              e.artifacts.some((a) => a.platform === platform && a.architecture === architecture),
          )
          if (!prior) return 'Unavailable'
          const check = resolveAgentAvailability({
            installedVersion: machine.agentVersion,
            channel: prior.channel,
            architecture,
            os: machine.os,
            platform,
            protocolVersion: machine.protocolVersion,
            installedServerVersion: buildInfo.version,
            entries: [prior],
            artifactAvailability: () => 'absent',
          })
          if (!check.compatible || check.state !== 'newer_version_installed')
            return 'Previous release incompatible'
          const artifact = verifiedReleases.find(
            (r) =>
              r.version === previous &&
              r.platform === platform &&
              r.arch === architecture &&
              r.protocolVersion === machine.protocolVersion &&
              prior.artifacts.some(
                (a) =>
                  a.platform === platform &&
                  a.architecture === architecture &&
                  a.checksum === r.checksum &&
                  a.sizeBytes === r.sizeBytes,
              ),
          )
          if (
            artifact &&
            (this.releases.isArtifactVerified(artifact) || this.releases.verifyArtifact(artifact))
          ) {
            if (platform === 'windows') {
              return agentUpdateCapable &&
                !activeJobId &&
                this.config.managementEnabled &&
                machine.managementEnabled &&
                machine.status === 'online'
                ? 'Rollback available'
                : 'Previous artifact verified'
            }
            return sshConfigured &&
              !activeJobId &&
              this.config.provisioningEnabled &&
              machine.status === 'online'
              ? 'Rollback available'
              : 'Previous artifact verified'
          }
          return 'Previous artifact required'
        })(),
        availableVersion: resolution.availableVersion,
        channel: settings.agentChannel,
        updateState: resolution.state,
        compatible: resolution.compatible,
        deploymentEligible: eligibility.eligible,
        eligibilityReasons: eligibility.reasons,
        agentUpdateCapable,
        deploymentTransport: eligibility.eligible
          ? platform === 'windows' && agentUpdateCapable
            ? 'agent_update'
            : 'ssh'
          : 'manual',
        managementEnabled: machine.managementEnabled,
        sshConfigured,
        online: machine.status === 'online' || machine.status === 'degraded',
        activeJobId,
        activeJobStatus,
        releaseId: matchingRelease?.id ?? null,
        artifactDownloadStatus: artifactRow?.status ?? null,
      }
    })
    for (const release of releases)
      release.rollbackAvailable =
        release.component === 'agent' &&
        agentRows.some(
          (row) =>
            row.installedVersion === release.version && row.rollbackStatus === 'Rollback available',
        )
    const outdated = agentRows.filter((row) => {
      if (!row.installedVersion || !row.availableVersion) return false
      try {
        return compareSemVer(row.availableVersion, row.installedVersion) > 0
      } catch {
        return false
      }
    }).length
    const upToDate = agentRows.filter(
      (row) =>
        row.updateState === 'up_to_date' ||
        row.updateState === 'newer_version_installed' ||
        row.updateState === 'prerelease_installed',
    ).length
    const updateAvailable = agentRows.filter((row) =>
      isUpdateAvailableState(row.updateState),
    ).length
    const manualIntervention = agentRows.filter(
      (row) =>
        row.updateState === 'manual_installation_required' ||
        (isUpdateAvailableState(row.updateState) &&
          !row.deploymentEligible &&
          row.eligibilityReasons.includes('manual_installation_required')),
    ).length
    const unsupported = agentRows.filter(
      (row) =>
        row.updateState === 'unsupported_architecture' ||
        row.updateState === 'unsupported_platform' ||
        row.updateState === 'incompatible_protocol',
    ).length
    const offline = agentRows.filter((row) => {
      if (row.online) return false
      if (!row.installedVersion || !row.availableVersion) return false
      try {
        return compareSemVer(row.availableVersion, row.installedVersion) > 0
      } catch {
        return false
      }
    }).length
    const cacheUsage = this.cache.usage()
    const demo = this.config.demoMode
    return {
      generatedAt: Date.now(),
      buildInfo: {
        application: buildInfo.application,
        version: buildInfo.version,
        gitCommit: buildInfo.gitCommit,
        buildTimestamp: buildInfo.buildTimestamp,
        channel: buildInfo.channel,
        releaseId: buildInfo.releaseId,
        apiVersion: buildInfo.apiVersion,
        databaseMigration: buildInfo.databaseMigration,
        installationMethod: buildInfo.installationMethod,
        development: buildInfo.development,
        verifiedOfficial: buildInfo.verifiedOfficial,
      },
      discovery: {
        enabled: settings.enabled,
        offline: settings.offline || demo,
        activeSource: settings.activeSource,
        effectiveSource: settings.effectiveSource,
        sourceName,
        sourceUrl: demo ? null : settings.sourceUrl,
        serverChannel: settings.serverChannel,
        agentChannel: settings.agentChannel,
        lastAttemptAt: settings.lastAttemptAt,
        lastSuccessAt: settings.lastSuccessAt,
        lastError: settings.lastError,
        nextCheckAt: settings.nextCheckAt,
        demoMode: demo,
        stale: settings.discoveryStale ?? false,
        officialDistributionIdentity: settings.officialDistributionIdentity ?? null,
        trustedCatalogKeyConfigured: settings.trustedCatalogKeyConfigured,
      },
      serverUpdate,
      agents: {
        total: agentRows.length,
        upToDate,
        updateAvailable,
        outdated,
        manualIntervention,
        unsupported,
        offline,
        incompatible: agentRows.filter((row) => !row.compatible).length,
        updateInProgress: agentRows.filter((row) => Boolean(row.activeJobId)).length,
        updateFailed: agentRows.filter(
          (row) =>
            !row.activeJobId &&
            (lastStatusFor(recentJobs, row.machineId) === 'failed' ||
              recentAgentUpdateJobs.find((job) => job.machineId === row.machineId)?.state ===
                'failed'),
        ).length,
        managementDisabled: agentRows.filter((row) => !row.managementEnabled).length,
        rows: agentRows,
      },
      cache: {
        directory: 'artifact-cache',
        readyArtifacts: cacheUsage.readyArtifacts,
        failedArtifacts: cacheUsage.failedArtifacts,
        totalBytes: cacheUsage.totalBytes,
        pinnedArtifacts: cacheUsage.pinnedArtifacts,
        retention: settings.cacheRetention,
      },
      releases,
    }
  }

  async checkNow(input: { manual: boolean; actor?: string }): Promise<{
    sourceId: string
    sourceName: string
    fetched: boolean
    conditional: boolean
    releases: number
  }> {
    const result = await this.discovery.checkNow({ manual: input.manual })
    if (input.manual) {
      this.audit.log(
        { type: 'user', id: input.actor ?? 'unknown' },
        'software_updates.check',
        { type: 'release_source', id: result.sourceId },
        { manual: true, releases: result.releases, sourceName: result.sourceName },
      )
    }
    if (this.settings.ensureRow().automaticDownload && !this.config.demoMode) {
      const settings = this.settings.dto()
      const sourceId = this.discovery.currentSourceId()
      const entries = this.allEntries()
      const rows = this.cache.list()
      for (const row of rows) {
        if (row.status !== 'available' || row.operatorSupplied) continue
        if (row.sourceId !== sourceId) continue
        if (row.component === 'server' && row.channel !== settings.serverChannel) continue
        if (row.component === 'agent' && row.channel !== settings.agentChannel) continue
        const entry = entries.find(
          (item) => item.component === row.component && item.version === row.version,
        )
        if (!entry || entry.revokedAt) continue
        if (row.component === 'server') {
          if (row.platform !== 'linux') continue
          if (row.architecture !== normalizeArchitecture(process.arch)) continue
          const resolution = resolveServerAvailability({
            installedVersion: getServerBuildInfo().version,
            channel: settings.serverChannel,
            entries: [entry],
          })
          if (resolution.state !== 'update_available') continue
        } else {
          const machineRows = this.db.select().from(machines).all()
          const needed = machineRows.some((machine) => {
            const platform = resolvePlatform({
              platform: machine.platform,
              os: machine.os,
              capabilities: machine.capabilities,
            })
            if (platform !== row.platform) return false
            const arch = normalizeArchitecture(machine.architecture)
            if (arch !== row.architecture) return false
            const resolution = resolveAgentAvailability({
              installedVersion: machine.agentVersion,
              channel: settings.agentChannel,
              architecture: machine.architecture,
              os: machine.os,
              platform,
              protocolVersion: machine.protocolVersion,
              installedServerVersion: getServerBuildInfo().version,
              entries: [entry],
              artifactAvailability: () => 'not_downloaded',
            })
            return (
              resolution.compatible &&
              (resolution.state === 'update_available' ||
                resolution.state === 'artifact_not_downloaded')
            )
          })
          if (!needed) continue
        }
        try {
          this.cache.queueDownload(row.id)
        } catch {
          // One unsuitable artifact must not abort discovery of the rest.
        }
      }
    }
    return result
  }

  updateSettings(patch: UpdateSettingsPatch, actor: string): SoftwareUpdateOverviewDTO {
    const before = this.settings.ensureRow()
    const updated = this.settings.update(patch)
    this.audit.log(
      { type: 'user', id: actor },
      'software_updates.settings.updated',
      { type: 'software_update_settings', id: 'default' },
      {
        previousVersion: before.version,
        newVersion: updated.version,
        activeSource: updated.activeSource,
        offline: updated.offline,
        serverChannel: updated.serverChannel,
        agentChannel: updated.agentChannel,
        automaticChecks: updated.automaticChecks,
        checkIntervalMinutes: updated.checkIntervalMinutes,
        automaticDownload: updated.automaticDownload,
        cacheRetention: updated.cacheRetention,
      },
    )
    if (updated.cacheRetention !== before.cacheRetention) {
      this.cache.enforceRetention(updated.cacheRetention)
    }
    return this.overview()
  }

  queueDownload(id: string, actor: string): ArtifactDownloadDTO {
    if (this.config.demoMode) {
      throw new SoftwareUpdateError(
        'demo_mode',
        'Real release downloads are disabled in demonstration mode; synthetic release scenarios are shown without contacting external sources.',
        403,
      )
    }
    const result = this.cache.queueDownload(id)
    this.audit.log(
      { type: 'user', id: actor },
      'software_updates.artifact.download',
      { type: 'artifact', id },
      { component: result.component, version: result.version, architecture: result.architecture },
    )
    void result
    return this.cache.get(id)!
  }

  cancelDownload(id: string, actor: string): ArtifactDownloadDTO {
    const result = this.cache.cancelDownload(id)
    this.audit.log(
      { type: 'user', id: actor },
      'software_updates.artifact.cancel',
      { type: 'artifact', id },
      { component: result.component, version: result.version },
    )
    return result
  }

  retryDownload(id: string, actor: string): ArtifactDownloadDTO {
    if (this.config.demoMode) {
      throw new SoftwareUpdateError(
        'demo_mode',
        'Real release downloads are disabled in demonstration mode',
        403,
      )
    }
    const result = this.cache.retryDownload(id)
    this.audit.log(
      { type: 'user', id: actor },
      'software_updates.artifact.retry',
      { type: 'artifact', id },
      { component: result.component, version: result.version },
    )
    return result
  }

  verifyDownload(id: string, actor: string): ReleaseVerificationResultDTO {
    const result = this.cache.verifyDownload(id)
    if (!result.verified) {
      this.audit.log(
        { type: 'user', id: actor },
        'software_updates.artifact.verification_failed',
        { type: 'artifact', id },
        { component: result.component, version: result.version },
      )
    }
    return result
  }

  pinArtifact(id: string, pinned: boolean, actor: string): ArtifactDownloadDTO {
    const result = this.cache.setPinned(id, pinned)
    this.audit.log(
      { type: 'user', id: actor },
      pinned ? 'software_updates.artifact.pin' : 'software_updates.artifact.unpin',
      { type: 'artifact', id },
      { component: result.component, version: result.version },
    )
    return result
  }

  removeArtifact(id: string, actor: string): ArtifactDownloadDTO {
    const existing = this.cache.get(id)
    if (!existing)
      throw new SoftwareUpdateError('artifact_not_found', 'Artifact download not found', 404)
    const result = this.cache.remove(id)
    this.audit.log(
      { type: 'user', id: actor },
      'software_updates.artifact.remove',
      { type: 'artifact', id },
      {
        component: result.component,
        version: result.version,
        architecture: result.architecture,
      },
    )
    return result
  }

  agentUpdatePreview(
    input: { version: string; machineIds?: string[] },
    issuedExpiry?: number,
  ): {
    version: string
    releaseInventoryId: string | null
    channel: ReleaseChannel
    fingerprint: string
    generatedAt: number
    expiresAt: number
    targets: Array<AgentUpdateRowDTO & { updateInProgress?: boolean; lastUpdateFailed?: boolean }>
    summary: {
      selected: number
      eligible: number
      ineligible: number
      offline: number
      upToDate: number
      requiresServerUpgrade: number
      activeConflicts: number
      unsupported: number
    }
    requiredArtifacts: ArtifactDownloadDTO[]
    rollbackTargets: Array<{ version: string; architecture: string; reason: string }>
  } {
    const entries = this.allEntries()
    const entry = entries.find(
      (item) => item.component === 'agent' && item.version === input.version,
    )
    if (!entry) {
      throw new SoftwareUpdateError(
        'release_not_found',
        `Agent release ${input.version} is not present in the verified release catalog`,
        404,
      )
    }
    const settings = this.settings.dto()
    const buildInfo = getServerBuildInfo()
    const downloads = this.cache.list()
    const verifiedReleases = this.db.select().from(agentReleases).all()
    const machineRows = this.db.select().from(machines).all()
    const selectedMachines = input.machineIds?.length
      ? machineRows.filter((machine) => input.machineIds?.includes(machine.id))
      : machineRows
    const activeJobs = this.db
      .select()
      .from(provisioningJobs)
      .where(inArray(provisioningJobs.status, ['queued', 'retrying', 'running', 'paused']))
      .all()
    const recentJobs = this.db
      .select()
      .from(provisioningJobs)
      .orderBy(desc(provisioningJobs.createdAt))
      .limit(500)
      .all()
    const activeAgentUpdateJobs = this.db
      .select()
      .from(agentUpdateJobs)
      .where(inArray(agentUpdateJobs.state, [...AGENT_UPDATE_ACTIVE_STATES]))
      .all()
    const recentAgentUpdateJobs = this.db
      .select()
      .from(agentUpdateJobs)
      .orderBy(desc(agentUpdateJobs.createdAt))
      .limit(500)
      .all()
    const targets = selectedMachines.map((machine) => {
      const platform = resolvePlatform({
        platform: machine.platform,
        os: machine.os,
        capabilities: machine.capabilities,
      })
      const resolution = resolveAgentAvailability({
        installedVersion: machine.agentVersion,
        channel: settings.agentChannel,
        architecture: machine.architecture,
        os: machine.os,
        platform,
        protocolVersion: machine.protocolVersion,
        installedServerVersion: buildInfo.version,
        entries: [entry],
        artifactAvailability: (release, artifactPlatform, architecture) =>
          this.artifactAvailability(
            release,
            artifactPlatform,
            architecture,
            downloads,
            verifiedReleases,
          ),
      })
      const architecture = normalizeArchitecture(machine.architecture)
      const artifactRow = downloads.find(
        (item) =>
          item.component === 'agent' &&
          item.version === entry.version &&
          item.platform === platform &&
          item.architecture === architecture,
      )
      const matchingRelease = verifiedReleases.find(
        (release) =>
          release.version === entry.version &&
          release.platform === platform &&
          release.arch === architecture,
      )
      const activeJob = activeJobs.find((job) => job.machineId === machine.id) ?? null
      const activeAgentUpdate =
        activeAgentUpdateJobs.find((job) => job.machineId === machine.id) ?? null
      const activeJobId = activeJob?.id ?? activeAgentUpdate?.id ?? null
      const activeJobStatus = activeJob?.status ?? activeAgentUpdate?.state ?? null
      const lastJob = recentJobs.find(
        (job) => job.machineId === machine.id && job.type === 'update',
      )
      const lastAgentUpdate =
        recentAgentUpdateJobs.find((job) => job.machineId === machine.id) ?? null
      const agentUpdateCapable = isAgentUpdateCapableMachine({
        capabilities: machine.capabilities,
        platform: machine.platform,
        os: machine.os,
        architecture: machine.architecture,
        protocolVersion: machine.protocolVersion,
      })
      const sshConfigured = Boolean(
        platform === 'linux' &&
          machine.managementEnabled &&
          machine.sshHost &&
          machine.sshUsername &&
          machine.sshCredentialRef &&
          machine.sshHostKeyFingerprint &&
          machine.sshPort &&
          this.provisioning.isAllowedHost(machine.sshHost) &&
          this.provisioning.isFingerprintApproved(
            machine.sshHost,
            machine.sshPort,
            machine.sshHostKeyFingerprint,
          ),
      )
      const artifactReady = Boolean(
        matchingRelease &&
          matchingRelease.protocolVersion === machine.protocolVersion &&
          resolution.release?.artifacts.some(
            (a) =>
              a.platform === platform &&
              a.architecture === architecture &&
              a.checksum === matchingRelease.checksum &&
              a.sizeBytes === matchingRelease.sizeBytes,
          ) &&
          (this.releases.isArtifactVerified(matchingRelease) ||
            this.releases.verifyArtifact(matchingRelease)),
      )
      const eligibility = resolveDeploymentEligibility({
        operatingMode: this.config.operatingMode,
        provisioningEnabled: this.config.provisioningEnabled,
        managementEnabled: this.config.managementEnabled && machine.managementEnabled,
        sshConfigured,
        online: machine.status === 'online' || machine.status === 'degraded',
        activeJobStatus,
        artifactReady,
        compatible: resolution.compatible && resolution.state === 'update_available',
        demoMode: this.config.demoMode,
        platform,
        agentUpdateCapable,
      })
      const deploymentTransport: AgentUpdateRowDTO['deploymentTransport'] = eligibility.eligible
        ? platform === 'windows' && agentUpdateCapable
          ? 'agent_update'
          : 'ssh'
        : 'manual'
      return {
        machineId: machine.id,
        displayName: machine.displayName,
        hostname: machine.hostname,
        os: machine.os,
        platform,
        architecture: machine.architecture,
        installedVersion: machine.agentVersion,
        availableVersion: entry.version,
        channel: settings.agentChannel,
        updateState: resolution.state,
        compatible: resolution.compatible,
        deploymentEligible: eligibility.eligible,
        eligibilityReasons: eligibility.reasons,
        agentUpdateCapable,
        deploymentTransport,
        managementEnabled: machine.managementEnabled,
        sshConfigured,
        online: machine.status === 'online' || machine.status === 'degraded',
        activeJobId,
        activeJobStatus,
        releaseId: matchingRelease?.id ?? null,
        artifactDownloadStatus: artifactRow?.status ?? null,
        lastUpdateFailed:
          !activeJobId && (lastJob?.status === 'failed' || lastAgentUpdate?.state === 'failed'),
      }
    })
    const canonical = JSON.stringify({
      channel: settings.agentChannel,
      serverVersion: buildInfo.version,
      selected: input.machineIds ? [...input.machineIds].sort() : null,
      version: entry.version,
      releaseId: entry.releaseId,
      metadata: entry,
      checksum: entry.artifacts.map((a) => `${a.platform}:${a.architecture}:${a.checksum}`).sort(),
      targets: targets
        .map((target) => ({
          id: target.machineId,
          installed: target.installedVersion,
          releaseId: target.releaseId,
          platform: target.platform,
          architecture: target.architecture,
          os: target.os,
          online: target.online,
          eligible: target.deploymentEligible,
          state: target.updateState,
          reasons: target.eligibilityReasons,
          activeJobId: target.activeJobId,
          artifact: target.artifactDownloadStatus,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    })
    const generatedAt = Date.now()
    const expiresAt = issuedExpiry ?? generatedAt + 10 * 60_000
    const requiredTargets = new Set(
      targets.map((t) => `${t.platform}:${normalizeArchitecture(t.architecture)}`),
    )
    const requiredArtifacts = downloads.filter(
      (item) =>
        item.component === 'agent' &&
        item.version === entry.version &&
        entry.artifacts.some(
          (a) =>
            requiredTargets.has(`${a.platform}:${a.architecture}`) &&
            a.platform === item.platform &&
            a.architecture === item.architecture &&
            a.checksum === item.checksum,
        ),
    )
    const rollbackTargets = downloads
      .filter(
        (item) =>
          item.component === 'agent' &&
          item.status === 'ready' &&
          item.filePresent &&
          targets.some(
            (t) =>
              t.installedVersion === item.version &&
              t.platform === item.platform &&
              normalizeArchitecture(t.architecture) === item.architecture,
          ) &&
          verifiedReleases.some(
            (r) =>
              r.version === item.version &&
              r.platform === item.platform &&
              r.arch === item.architecture &&
              r.checksum === item.checksum &&
              (this.releases.isArtifactVerified(r) || this.releases.verifyArtifact(r)),
          ) &&
          compareSemVer(entry.version, item.version) > 0,
      )
      .map((item) => ({
        version: item.version,
        platform: item.platform,
        architecture: item.architecture,
        reason: 'Previously verified cached artifact',
      }))
    return {
      version: entry.version,
      releaseInventoryId: targets.find((target) => target.deploymentEligible)?.releaseId ?? null,
      channel: entry.channel,
      fingerprint: createHmac('sha256', this.previewKey)
        .update(String(expiresAt))
        .update(canonical)
        .digest('hex'),
      generatedAt,
      expiresAt,
      targets,
      summary: {
        selected: targets.length,
        eligible: targets.filter((target) => target.deploymentEligible).length,
        ineligible: targets.filter(
          (target) =>
            !target.deploymentEligible &&
            target.online &&
            target.updateState !== 'up_to_date' &&
            target.updateState !== 'newer_version_installed' &&
            target.updateState !== 'prerelease_installed',
        ).length,
        offline: targets.filter((target) => !target.online).length,
        upToDate: targets.filter(
          (target) =>
            target.updateState === 'up_to_date' ||
            target.updateState === 'newer_version_installed' ||
            target.updateState === 'prerelease_installed',
        ).length,
        requiresServerUpgrade: targets.filter(
          (target) => target.updateState === 'server_update_required',
        ).length,
        activeConflicts: targets.filter((target) => Boolean(target.activeJobId)).length,
        unsupported: targets.filter(
          (target) =>
            target.updateState === 'unsupported_architecture' ||
            target.updateState === 'unsupported_platform' ||
            target.updateState === 'incompatible_protocol',
        ).length,
      },
      requiredArtifacts,
      rollbackTargets,
    }
  }

  private preferenceKey(userId: string): string {
    return `internal.updatePreferences:${userId}`
  }

  preferences(userId: string): UpdatePreferencesDTO {
    const row = this.db
      .select({ value: appSettings.value })
      .from(appSettings)
      .where(eq(appSettings.key, this.preferenceKey(userId)))
      .get()
    const value = (row?.value ?? {}) as Partial<UpdatePreferencesDTO>
    const skipped = Array.isArray(value.skippedReleases)
      ? value.skippedReleases
          .filter((item): item is string => typeof item === 'string')
          .slice(0, 500)
      : []
    const reminders: Record<string, number> = {}
    if (value.reminders && typeof value.reminders === 'object') {
      for (const [key, at] of Object.entries(value.reminders)) {
        if (typeof at === 'number' && Number.isFinite(at)) reminders[key] = at
      }
    }
    const now = Date.now()
    for (const [key, at] of Object.entries(reminders)) if (at <= now) delete reminders[key]
    return { skippedReleases: skipped, reminders }
  }

  updatePreferences(
    userId: string,
    patch: UpdatePreferencesPatch,
    actor: string,
  ): UpdatePreferencesDTO {
    const current = this.preferences(userId)
    let skipped = [...current.skippedReleases]
    const reminders = { ...current.reminders }
    const releaseKey = patch.skipRelease ?? patch.clearSkip ?? patch.remindRelease
    if (releaseKey !== undefined && !/^(server|agent):[0-9A-Za-z.+-]{1,64}$/.test(releaseKey)) {
      throw new SoftwareUpdateError(
        'invalid_release_key',
        'Release identity must look like server:0.2.1 or agent:0.6.4',
        422,
      )
    }
    if (patch.skipRelease) {
      if (!skipped.includes(patch.skipRelease)) skipped.push(patch.skipRelease)
      delete reminders[patch.skipRelease]
    }
    if (patch.clearSkip) skipped = skipped.filter((key) => key !== patch.clearSkip)
    if (patch.snooze) {
      const key = patch.remindRelease
      if (!key) {
        throw new SoftwareUpdateError(
          'invalid_reminder',
          'remindRelease is required when snoozing a release',
          422,
        )
      }
      const until = Date.now() + (patch.snooze === 'tomorrow' ? 24 * 3600_000 : 7 * 24 * 3600_000)
      reminders[key] = until
    }
    if (patch.remindAt !== undefined) {
      const key = patch.remindRelease
      if (!key) {
        throw new SoftwareUpdateError(
          'invalid_reminder',
          'remindRelease is required when setting a reminder',
          422,
        )
      }
      if (patch.remindAt === null) delete reminders[key]
      else if (!Number.isFinite(patch.remindAt) || patch.remindAt < Date.now() - 60_000) {
        throw new SoftwareUpdateError(
          'invalid_reminder',
          'Reminder time must be a future timestamp',
          422,
        )
      } else reminders[key] = patch.remindAt
    }
    const value: UpdatePreferencesDTO = { skippedReleases: skipped.slice(-500), reminders }
    this.db
      .insert(appSettings)
      .values({ key: this.preferenceKey(userId), value, updatedAt: Date.now() })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value, updatedAt: Date.now() },
      })
      .run()
    this.audit.log(
      { type: 'user', id: actor },
      'software_updates.preferences.updated',
      { type: 'user', id: userId },
      { skipped: value.skippedReleases.length, reminders: Object.keys(value.reminders).length },
    )
    return value
  }

  acquireRelease(input: {
    component: 'server' | 'agent'
    version: string
    architectures?: Array<'amd64' | 'arm64'>
    targets?: Array<{ platform: ReleasePlatform; architecture: 'amd64' | 'arm64' }>
    actor: string
  }): ReleaseDownloadResultDTO {
    if (this.config.demoMode) {
      throw new SoftwareUpdateError(
        'demo_mode',
        'Real release downloads are disabled in demonstration mode; no machine was changed.',
        403,
      )
    }
    const entry = this.findCatalogEntry(input.component, input.version)
    if (!entry || entry.revokedAt) {
      throw new SoftwareUpdateError(
        'release_not_found',
        `Release ${input.component} ${input.version} is not available from the verified catalog`,
        404,
      )
    }
    const requestedTargets =
      input.targets && input.targets.length > 0
        ? input.targets
        : (input.architectures ?? []).map((architecture) => ({
            platform: 'linux' as const,
            architecture,
          }))
    const seenTargets = new Map<
      string,
      { platform: ReleasePlatform; architecture: ReleaseArchitecture }
    >()
    for (const target of requestedTargets) {
      if (target.platform !== 'linux' && target.platform !== 'windows') {
        throw new SoftwareUpdateError(
          'unsupported_platform',
          `Platform ${String(target.platform)} is not supported`,
          422,
        )
      }
      if (entry.component === 'server' && target.platform !== 'linux') {
        throw new SoftwareUpdateError('unsupported_platform', 'Server releases are Linux-only', 422)
      }
      if (target.architecture !== 'amd64' && target.architecture !== 'arm64') {
        throw new SoftwareUpdateError(
          'unsupported_architecture',
          `Architecture ${String(target.architecture)} is not supported`,
          422,
        )
      }
      if (
        !entry.artifacts.some(
          (artifact) =>
            artifact.platform === target.platform && artifact.architecture === target.architecture,
        )
      ) {
        throw new SoftwareUpdateError(
          'artifact_not_found',
          `Release ${input.version} does not provide a ${target.platform}/${target.architecture} artifact`,
          422,
        )
      }
      seenTargets.set(`${target.platform}:${target.architecture}`, {
        platform: target.platform,
        architecture: target.architecture,
      })
    }
    const selected = [...seenTargets.values()]
    if (!selected.length) {
      throw new SoftwareUpdateError(
        'invalid_architectures',
        'Select at least one approved release artifact target',
        422,
      )
    }
    const effective = this.settings.effective()
    const sourceId = this.discovery.currentSourceId()
    if (
      !this.cache
        .forRelease(entry.component, entry.version)
        .some((row) => row.sourceId === sourceId)
    ) {
      this.cache.registerCatalogEntry({
        sourceId,
        entry,
        baseUrl: effective.sourceUrl,
      })
    }
    const queued: ArtifactDownloadDTO[] = []
    for (const target of selected) {
      const artifact = entry.artifacts.find(
        (item) => item.platform === target.platform && item.architecture === target.architecture,
      )!
      const row = this.cache.findIdentity({
        component: entry.component,
        version: entry.version,
        platform: artifact.platform,
        architecture: target.architecture,
        checksum: artifact.checksum,
      })
      if (!row) {
        throw new SoftwareUpdateError(
          'artifact_unavailable',
          `Artifact ${artifact.name} has no download URL or verified local copy`,
          409,
        )
      }
      if (row.status === 'ready') {
        queued.push(this.cache.get(row.id)!)
        continue
      }
      if (row.status === 'queued' || row.status === 'downloading' || row.status === 'verifying') {
        queued.push(this.cache.get(row.id)!)
        continue
      }
      if (row.status === 'failed') {
        queued.push(this.cache.retryDownload(row.id))
      } else {
        queued.push(this.cache.queueDownload(row.id))
      }
    }
    this.audit.log(
      { type: 'user', id: input.actor },
      'software_updates.release.download',
      { type: 'release', id: `${entry.component}:${entry.version}` },
      {
        component: entry.component,
        version: entry.version,
        targets: selected,
      },
    )
    return {
      component: entry.component,
      version: entry.version,
      message:
        entry.component === 'agent'
          ? 'Downloading this release will not update any machines. Verified artifacts become available for later deployment.'
          : 'Downloading this release does not install it. Installation requires a separate reviewed update request.',
      downloads: this.cache.forRelease(entry.component, entry.version),
    }
  }

  async importLocal(actor: string): Promise<SoftwareUpdateOverviewDTO> {
    const effective = this.settings.effective()
    await this.discovery.importLocalArtifacts(effective)
    this.audit.log(
      { type: 'user', id: actor },
      'software_updates.import_local',
      { type: 'release_source', id: 'local' },
      { manual: true },
    )
    return this.overview()
  }

  enforceRetention(actor: string): {
    removed: ArtifactDownloadDTO[]
    overview: SoftwareUpdateOverviewDTO
  } {
    const retention = this.settings.ensureRow().cacheRetention
    const removed = this.cache.enforceRetention(retention)
    if (removed.length) {
      this.audit.log(
        { type: 'user', id: actor },
        'software_updates.cache.retention',
        { type: 'artifact_cache', id: 'default' },
        { retention, removed: removed.length },
      )
    }
    return { removed, overview: this.overview() }
  }
}

function lastStatusFor(
  jobs: Array<typeof provisioningJobs.$inferSelect>,
  machineId: string,
): string | null {
  return jobs.find((job) => job.machineId === machineId)?.status ?? null
}
