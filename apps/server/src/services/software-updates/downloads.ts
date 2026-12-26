import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
  unlinkSync,
} from 'node:fs'
import { chmod, mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { AppDatabase } from '@monitoring/database'
import {
  agentReleases,
  agentUpdateJobs,
  appSettings,
  artifactDownloads,
  machines,
  provisioningJobs,
  rollouts,
} from '@monitoring/database'
import type { ArtifactDownloadDTO, ReleaseVerificationResultDTO } from '@monitoring/protocol'
import type {
  ReleaseCatalogArtifact,
  ReleaseCatalogEntry,
  ReleasePlatform,
} from '@monitoring/shared/releases.ts'
import { compareSemVer } from '@monitoring/shared/semver.ts'
import { and, eq, inArray } from 'drizzle-orm'
import type { AppConfig } from '../../config.ts'
import type { Logger } from '../../logger.ts'
import { AGENT_UPDATE_ACTIVE_STATES } from '../agent-updates/eligibility.ts'
import { resolvePlatform } from '../platform.ts'
import { SoftwareUpdateError } from './errors.ts'

type DownloadRow = typeof artifactDownloads.$inferSelect

const MAX_DOWNLOAD_CONCURRENCY = 2
const MAX_DOWNLOAD_ATTEMPTS = 5
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
const MAX_REDIRECTS = 3
const DISK_SAFETY_MARGIN_BYTES = 16 * 1024 * 1024
const ARTIFACT_VERIFICATION_CACHE_KEY = 'internal.artifactVerificationCache'

function safeBaseName(name: string): boolean {
  return (
    Boolean(name) &&
    name.length <= 255 &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..')
  )
}

function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`)
}

function regularFile(path: string): boolean {
  try {
    const stats = lstatSync(path)
    return stats.isFile() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

interface CachedFileVerification {
  fingerprint: string
  checksum: string
  sizeBytes: number
  ok: boolean
  reason?: string
}

export class ArtifactCacheService {
  private processing = false
  private stopped = false
  private readonly active = new Map<string, AbortController>()
  private readonly cancelled = new Set<string>()
  private readonly verificationCache = new Map<string, CachedFileVerification>()
  private verificationCacheLoaded = false
  private readonly externalVerifier?: (input: {
    artifactPath: string
    checksum: string
    sizeBytes: number
  }) => boolean

  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly onAgentArtifactReady?: (row: DownloadRow) => void,
    options: {
      createDirectories?: boolean
      isArtifactVerified?: (input: {
        artifactPath: string
        checksum: string
        sizeBytes: number
      }) => boolean
    } = {},
  ) {
    this.externalVerifier = options.isArtifactVerified
    this.loadVerificationCache()
    if (options.createDirectories !== false) {
      mkdirSync(this.config.artifactCacheDir, { recursive: true, mode: 0o750 })
      mkdirSync(join(this.config.artifactCacheDir, '.tmp'), { recursive: true, mode: 0o750 })
    }
  }

  private loadVerificationCache(): void {
    if (this.verificationCacheLoaded) return
    this.verificationCacheLoaded = true
    try {
      const row = this.db
        .select({ value: appSettings.value })
        .from(appSettings)
        .where(eq(appSettings.key, ARTIFACT_VERIFICATION_CACHE_KEY))
        .get()
      if (!row?.value || typeof row.value !== 'object') return
      const entries = (row.value as { entries?: Record<string, unknown> }).entries
      if (!entries || typeof entries !== 'object') return
      for (const [filePath, raw] of Object.entries(entries)) {
        if (!raw || typeof raw !== 'object') continue
        const value = raw as Record<string, unknown>
        if (
          typeof value.fingerprint === 'string' &&
          typeof value.checksum === 'string' &&
          typeof value.sizeBytes === 'number' &&
          Number.isSafeInteger(value.sizeBytes) &&
          typeof value.ok === 'boolean' &&
          (value.reason === undefined || typeof value.reason === 'string')
        ) {
          this.verificationCache.set(filePath, {
            fingerprint: value.fingerprint,
            checksum: value.checksum,
            sizeBytes: value.sizeBytes,
            ok: value.ok,
            ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
          })
        }
      }
    } catch {
      // Corrupt or unavailable cache entries are ignored and rebuilt on demand.
    }
  }

  private persistVerificationCache(): void {
    try {
      const entries: Record<string, CachedFileVerification> = {}
      for (const [filePath, record] of this.verificationCache) entries[filePath] = record
      const value = { version: 1, entries }
      const now = Date.now()
      this.db
        .insert(appSettings)
        .values({ key: ARTIFACT_VERIFICATION_CACHE_KEY, value, updatedAt: now, updatedBy: null })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: { value, updatedAt: now, updatedBy: null },
        })
        .run()
    } catch (error) {
      this.logger.warn('artifact_verification_cache_persist_failed', {
        error: String(error),
      })
    }
  }

  start(): void {
    this.stopped = false
    this.recoverInterrupted()
    this.reconcileCache()
    void this.processQueue()
  }

  stop(): void {
    this.stopped = true
    for (const controller of this.active.values()) controller.abort()
    this.active.clear()
  }

  recoverInterrupted(): void {
    const now = Date.now()
    const interrupted = this.db
      .select()
      .from(artifactDownloads)
      .where(inArray(artifactDownloads.status, ['downloading', 'verifying']))
      .all()
    for (const row of interrupted) {
      this.db
        .update(artifactDownloads)
        .set({
          status: 'failed',
          error: 'Download interrupted by server restart; retry is safe',
          updatedAt: now,
        })
        .where(eq(artifactDownloads.id, row.id))
        .run()
    }
    const queued = this.db
      .select()
      .from(artifactDownloads)
      .where(eq(artifactDownloads.status, 'queued'))
      .all()
    for (const row of queued) {
      this.db
        .update(artifactDownloads)
        .set({
          status: 'failed',
          error: 'Queued download interrupted by server restart; retry is safe',
          updatedAt: now,
        })
        .where(eq(artifactDownloads.id, row.id))
        .run()
    }
    const tmpDir = join(this.config.artifactCacheDir, '.tmp')
    if (existsSync(tmpDir)) {
      for (const entry of readdirSync(tmpDir)) {
        try {
          unlinkSync(join(tmpDir, entry))
        } catch {
          // best-effort cleanup
        }
      }
    }
  }

  reconcileCache(): void {
    const now = Date.now()
    const ready = this.db
      .select()
      .from(artifactDownloads)
      .where(eq(artifactDownloads.status, 'ready'))
      .all()
    for (const row of ready) {
      if (!row.cachePath) {
        this.db
          .update(artifactDownloads)
          .set({ status: 'failed', error: 'Cached artifact path is missing', updatedAt: now })
          .where(eq(artifactDownloads.id, row.id))
          .run()
        continue
      }
      const valid = this.verifyFile(row.cachePath, row.checksum, row.sizeBytes)
      if (valid.ok && row.component === 'agent' && !row.operatorSupplied) {
        const broken = this.db
          .select()
          .from(agentReleases)
          .where(
            and(
              eq(agentReleases.version, row.version),
              eq(agentReleases.platform, row.platform),
              eq(agentReleases.arch, row.architecture),
              eq(agentReleases.checksum, row.checksum),
              eq(agentReleases.artifactPath, ''),
            ),
          )
          .get()
        if (broken) this.onAgentArtifactReady?.(row)
      }
      if (!valid.ok) {
        this.db
          .update(artifactDownloads)
          .set({
            status: row.operatorSupplied ? 'failed' : 'failed',
            error: `Cached artifact is unavailable or modified: ${valid.reason}`,
            cachePath: row.operatorSupplied ? row.cachePath : null,
            updatedAt: now,
          })
          .where(eq(artifactDownloads.id, row.id))
          .run()
      }
    }
  }

  private fileFingerprint(path: string): { fingerprint: string; size: bigint } | null {
    try {
      const stats = lstatSync(path, { bigint: true })
      if (!stats.isFile() || stats.isSymbolicLink()) return null
      return {
        fingerprint: `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
        size: stats.size,
      }
    } catch {
      return null
    }
  }

  private verifyFile(
    path: string,
    checksum: string,
    sizeBytes: number,
  ): { ok: true } | { ok: false; reason: string } {
    const before = this.fileFingerprint(path)
    if (!before) return { ok: false, reason: 'file missing or not a regular file' }
    if (before.size !== BigInt(sizeBytes)) return { ok: false, reason: 'size mismatch' }
    const cached = this.verificationCache.get(path)
    if (
      cached &&
      cached.fingerprint === before.fingerprint &&
      cached.checksum === checksum &&
      cached.sizeBytes === sizeBytes
    ) {
      return cached.ok
        ? { ok: true }
        : { ok: false, reason: cached.reason ?? 'verification failed' }
    }
    if (this.externalVerifier?.({ artifactPath: path, checksum, sizeBytes })) {
      this.verificationCache.set(path, {
        fingerprint: before.fingerprint,
        checksum,
        sizeBytes,
        ok: true,
      })
      this.persistVerificationCache()
      return { ok: true }
    }
    let actual: string
    try {
      const data = readFileSync(path)
      actual = createHash('sha256').update(data).digest('hex')
    } catch (error) {
      return { ok: false, reason: `unreadable: ${String(error)}` }
    }
    const after = this.fileFingerprint(path)
    if (!after || after.fingerprint !== before.fingerprint) {
      return { ok: false, reason: 'file changed during verification' }
    }
    const ok = actual === checksum
    this.verificationCache.set(path, {
      fingerprint: after.fingerprint,
      checksum,
      sizeBytes,
      ok,
      reason: ok ? undefined : 'checksum mismatch',
    })
    this.persistVerificationCache()
    return ok ? { ok: true } : { ok: false, reason: 'checksum mismatch' }
  }

  private toDto(row: DownloadRow): ArtifactDownloadDTO {
    let status = row.status
    let error = row.error
    const filePresent = Boolean(row.cachePath && regularFile(row.cachePath))
    if (status === 'ready' && row.cachePath && !filePresent) {
      status = 'failed'
      error = error ?? 'Cached artifact file is missing'
    }
    return {
      id: row.id,
      sourceId: row.sourceId,
      component: row.component as 'server' | 'agent',
      version: row.version,
      channel: row.channel as ArtifactDownloadDTO['channel'],
      releaseId: row.releaseId,
      platform: row.platform,
      architecture: row.architecture,
      artifactName: row.artifactName,
      checksum: row.checksum,
      sizeBytes: row.sizeBytes,
      url: row.url,
      status,
      bytesDownloaded: row.bytesDownloaded,
      percent:
        row.sizeBytes > 0
          ? Math.min(100, Math.round((row.bytesDownloaded / row.sizeBytes) * 100))
          : 0,
      error,
      attempts: row.attempts,
      pinned: row.pinned,
      operatorSupplied: row.operatorSupplied,
      filePresent,
      cacheFilePath: row.cachePath
        ? isWithin(resolve(this.config.artifactCacheDir), resolve(row.cachePath))
          ? relative(resolve(this.config.artifactCacheDir), resolve(row.cachePath))
          : `operator-supplied/${row.artifactName}`
        : null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      completedAt: row.completedAt,
    }
  }

  get(id: string): ArtifactDownloadDTO | null {
    const row = this.db.select().from(artifactDownloads).where(eq(artifactDownloads.id, id)).get()
    return row ? this.toDto(row) : null
  }

  list(): ArtifactDownloadDTO[] {
    return this.db
      .select()
      .from(artifactDownloads)
      .all()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((row) => this.toDto(row))
  }

  forRelease(component: string, version: string): ArtifactDownloadDTO[] {
    return this.db
      .select()
      .from(artifactDownloads)
      .where(
        and(eq(artifactDownloads.component, component), eq(artifactDownloads.version, version)),
      )
      .all()
      .map((row) => this.toDto(row))
  }

  findIdentity(input: {
    component: string
    version: string
    platform: string
    architecture: string
    checksum: string
  }): DownloadRow | null {
    return (
      this.db
        .select()
        .from(artifactDownloads)
        .where(
          and(
            eq(artifactDownloads.component, input.component),
            eq(artifactDownloads.version, input.version),
            eq(artifactDownloads.platform, input.platform),
            eq(artifactDownloads.architecture, input.architecture),
            eq(artifactDownloads.checksum, input.checksum),
          ),
        )
        .get() ?? null
    )
  }

  registerCatalogEntry(input: {
    sourceId: string
    entry: ReleaseCatalogEntry
    baseUrl: string | null
    operatorArtifactRoot?: string
  }): ArtifactDownloadDTO[] {
    const results: ArtifactDownloadDTO[] = []
    const now = Date.now()
    for (const artifact of input.entry.artifacts) {
      const existing = this.findIdentity({
        component: input.entry.component,
        version: input.entry.version,
        platform: artifact.platform,
        architecture: artifact.architecture,
        checksum: artifact.checksum,
      })
      let url: string | null = null
      if (artifact.url) {
        try {
          url = input.baseUrl ? new URL(artifact.url, input.baseUrl).toString() : artifact.url
        } catch {
          url = artifact.url
        }
      } else if (input.baseUrl) {
        url = new URL(artifact.name, input.baseUrl).toString()
      }
      const localPath = input.operatorArtifactRoot
        ? this.resolveOperatorArtifact(input.operatorArtifactRoot, artifact)
        : null
      const localValid = localPath
        ? this.verifyFile(localPath, artifact.checksum, artifact.sizeBytes).ok
        : false
      if (existing) {
        const keepStatus =
          existing.status === 'ready' ||
          existing.status === 'queued' ||
          existing.status === 'downloading' ||
          existing.status === 'verifying'
        const update: Partial<DownloadRow> = {
          sourceId: input.sourceId,
          channel: input.entry.channel,
          releaseId: input.entry.releaseId,
          artifactName: artifact.name,
          sizeBytes: artifact.sizeBytes,
          url: url ?? existing.url,
          updatedAt: now,
        }
        if (localPath && localValid) {
          update.status = 'ready'
          update.cachePath = localPath
          update.operatorSupplied = true
          update.error = null
          update.completedAt = existing.completedAt ?? now
          update.bytesDownloaded = artifact.sizeBytes
        } else if (!keepStatus && existing.status === 'removed') {
          update.status = localPath ? (localValid ? 'ready' : 'available') : 'available'
        }
        this.db
          .update(artifactDownloads)
          .set(update)
          .where(eq(artifactDownloads.id, existing.id))
          .run()
        results.push(this.get(existing.id)!)
        continue
      }
      const id = crypto.randomUUID()
      const status = localPath && localValid ? 'ready' : 'available'
      const row: DownloadRow = {
        id,
        sourceId: input.sourceId,
        component: input.entry.component,
        version: input.entry.version,
        channel: input.entry.channel,
        releaseId: input.entry.releaseId,
        platform: artifact.platform,
        architecture: artifact.architecture,
        artifactName: artifact.name,
        checksum: artifact.checksum,
        sizeBytes: artifact.sizeBytes,
        url,
        status,
        cachePath: status === 'ready' && localPath ? localPath : null,
        bytesDownloaded: status === 'ready' ? artifact.sizeBytes : 0,
        error: null,
        attempts: 0,
        pinned: false,
        operatorSupplied: Boolean(localPath && localValid),
        createdAt: now,
        updatedAt: now,
        completedAt: status === 'ready' ? now : null,
      }
      this.db.insert(artifactDownloads).values(row).run()
      results.push(this.toDto(row))
    }
    return results
  }

  private resolveOperatorArtifact(root: string, artifact: ReleaseCatalogArtifact): string | null {
    const name = artifact.artifactFile ?? artifact.name
    if (!safeBaseName(name)) return null
    try {
      const realRoot = realpathSync(root)
      const candidate = resolve(realRoot, name)
      if (!isWithin(realRoot, candidate)) return null
      if (!regularFile(candidate)) return null
      return candidate
    } catch {
      return null
    }
  }

  registerLocalAgentEntries(input: {
    sourceId: string
    operatorArtifactRoot: string
    rows: Array<{
      version: string
      arch: string
      platform?: string
      checksum: string
      sizeBytes: number
      protocolVersion: number
      buildTimestamp: number
      notes: string | null
      channel: string
      artifactPath: string
      artifactFile: string
    }>
  }): ArtifactDownloadDTO[] {
    const grouped = new Map<string, ReleaseCatalogEntry>()
    for (const row of input.rows) {
      const channel = row.channel === 'beta' || row.channel === 'legacy' ? row.channel : 'stable'
      const platform: ReleasePlatform = row.platform === 'windows' ? 'windows' : 'linux'
      const key = `${row.version}:${channel}`
      let entry = grouped.get(key)
      if (!entry) {
        entry = {
          component: 'agent',
          version: row.version,
          channel,
          releaseId: `agent-${row.version}`,
          publishedAt: row.buildTimestamp,
          sourceRevision: 'operator-supplied',
          notes: row.notes,
          platforms: [],
          architectures: [],
          artifacts: [],
          minimumServerVersion: null,
          protocolRange: {
            minimum: row.protocolVersion,
            maximum: row.protocolVersion,
          },
          databaseMigration: null,
          upgradeNotes: null,
          rollbackNotes: null,
        }
        grouped.set(key, entry)
      }
      if (row.arch === 'amd64' || row.arch === 'arm64') {
        if (!entry.platforms.includes(platform)) entry.platforms.push(platform)
        if (!entry.architectures.includes(row.arch)) entry.architectures.push(row.arch)
        entry.artifacts.push({
          id: `${row.artifactFile}-${platform}-${row.arch}`,
          name: row.artifactFile,
          platform,
          architecture: row.arch,
          checksum: row.checksum,
          sizeBytes: row.sizeBytes,
          artifactFile: row.artifactFile,
        })
      }
    }
    const results: ArtifactDownloadDTO[] = []
    for (const entry of grouped.values()) {
      results.push(
        ...this.registerCatalogEntry({
          sourceId: input.sourceId,
          entry,
          baseUrl: null,
          operatorArtifactRoot: input.operatorArtifactRoot,
        }),
      )
    }
    return results
  }

  queueDownload(id: string): ArtifactDownloadDTO {
    const row = this.db.select().from(artifactDownloads).where(eq(artifactDownloads.id, id)).get()
    if (!row)
      throw new SoftwareUpdateError('artifact_not_found', 'Artifact download not found', 404)
    if (row.operatorSupplied) {
      throw new SoftwareUpdateError(
        'operator_supplied_read_only',
        'Operator-supplied artifacts are read-only and cannot be downloaded or replaced from the dashboard',
        409,
      )
    }
    if (['queued', 'downloading', 'verifying'].includes(row.status)) return this.toDto(row)
    if (row.status === 'ready') return this.toDto(row)
    if (row.attempts >= MAX_DOWNLOAD_ATTEMPTS) {
      throw new SoftwareUpdateError(
        'retry_limit_reached',
        `Artifact download reached the retry limit (${MAX_DOWNLOAD_ATTEMPTS}); remove the entry or refresh the source before retrying`,
        409,
      )
    }
    if (!row.url) {
      throw new SoftwareUpdateError(
        'url_unavailable',
        'No download URL is available for this artifact. Use a local operator artifact directory or configure a signed HTTP source.',
        422,
      )
    }
    const now = Date.now()
    this.db
      .update(artifactDownloads)
      .set({ status: 'queued', error: null, bytesDownloaded: 0, updatedAt: now })
      .where(eq(artifactDownloads.id, id))
      .run()
    void this.processQueue()
    return this.get(id)!
  }

  cancelDownload(id: string): ArtifactDownloadDTO {
    const row = this.db.select().from(artifactDownloads).where(eq(artifactDownloads.id, id)).get()
    if (!row)
      throw new SoftwareUpdateError('artifact_not_found', 'Artifact download not found', 404)
    if (row.status === 'queued') {
      this.db
        .update(artifactDownloads)
        .set({ status: 'failed', error: 'Cancelled by administrator', updatedAt: Date.now() })
        .where(eq(artifactDownloads.id, id))
        .run()
      return this.get(id)!
    }
    if (row.status === 'downloading' || row.status === 'verifying') {
      this.cancelled.add(id)
      this.active.get(id)?.abort()
      this.db
        .update(artifactDownloads)
        .set({ status: 'failed', error: 'Cancelled by administrator', updatedAt: Date.now() })
        .where(eq(artifactDownloads.id, id))
        .run()
      return this.get(id)!
    }
    throw new SoftwareUpdateError(
      'not_cancellable',
      'Artifact is not currently being downloaded',
      409,
    )
  }

  retryDownload(id: string): ArtifactDownloadDTO {
    return this.queueDownload(id)
  }

  verifyDownload(id: string): ReleaseVerificationResultDTO {
    const row = this.db.select().from(artifactDownloads).where(eq(artifactDownloads.id, id)).get()
    if (!row)
      throw new SoftwareUpdateError('artifact_not_found', 'Artifact download not found', 404)
    const path = row.cachePath
    const present = Boolean(path && regularFile(path))
    const sizeValid = Boolean(path && present && lstatSync(path).size === row.sizeBytes)
    const checksumValid = Boolean(
      path && present && sizeValid && this.verifyFile(path, row.checksum, row.sizeBytes).ok,
    )
    if (row.status === 'ready' && (!present || !sizeValid || !checksumValid)) {
      this.db
        .update(artifactDownloads)
        .set({
          status: 'failed',
          error: 'Cached artifact failed integrity verification',
          updatedAt: Date.now(),
        })
        .where(eq(artifactDownloads.id, id))
        .run()
    }
    return {
      verified: present && sizeValid && checksumValid,
      component: row.component as 'server' | 'agent',
      version: row.version,
      artifacts: [
        {
          artifact: {
            id: `${row.artifactName}-${row.architecture}`,
            name: row.artifactName,
            platform: row.platform as ReleasePlatform,
            architecture: row.architecture as 'amd64' | 'arm64',
            checksum: row.checksum,
            sizeBytes: row.sizeBytes,
          },
          checksumValid,
          sizeValid,
          filePresent: present,
          expectedChecksum: row.checksum,
          expectedSizeBytes: row.sizeBytes,
        },
      ],
    }
  }

  setPinned(id: string, pinned: boolean): ArtifactDownloadDTO {
    const row = this.db.select().from(artifactDownloads).where(eq(artifactDownloads.id, id)).get()
    if (!row)
      throw new SoftwareUpdateError('artifact_not_found', 'Artifact download not found', 404)
    this.db
      .update(artifactDownloads)
      .set({ pinned, updatedAt: Date.now() })
      .where(eq(artifactDownloads.id, id))
      .run()
    return this.get(id)!
  }

  protectedReason(row: DownloadRow): string | null {
    if (row.operatorSupplied) return 'Operator-supplied artifacts are read-only and never deleted'
    if (row.pinned) return 'Artifact is pinned; unpin it before removal'
    const activeRollouts = this.db
      .select()
      .from(rollouts)
      .where(inArray(rollouts.status, ['running', 'paused', 'queued', 'preparing']))
      .all()
    for (const rollout of activeRollouts) {
      if (!rollout.releaseId) continue
      const release = this.db
        .select()
        .from(agentReleases)
        .where(eq(agentReleases.id, rollout.releaseId))
        .get()
      if (
        release &&
        row.component === 'agent' &&
        release.version === row.version &&
        release.platform === row.platform &&
        release.arch === row.architecture
      ) {
        return 'Artifact is required by an active rollout'
      }
    }
    if (row.component === 'agent') {
      const activeJobs = this.db
        .select()
        .from(provisioningJobs)
        .where(inArray(provisioningJobs.status, ['queued', 'retrying', 'running', 'paused']))
        .all()
      for (const job of activeJobs) {
        if (!job.releaseId) continue
        const release = this.db
          .select()
          .from(agentReleases)
          .where(eq(agentReleases.id, job.releaseId))
          .get()
        if (
          release?.version === row.version &&
          release.platform === row.platform &&
          release.arch === row.architecture
        ) {
          return 'Artifact is required by an active deployment'
        }
      }
      const activeAgentUpdateJobs = this.db
        .select()
        .from(agentUpdateJobs)
        .where(inArray(agentUpdateJobs.state, [...AGENT_UPDATE_ACTIVE_STATES]))
        .all()
      for (const job of activeAgentUpdateJobs) {
        if (job.platform !== row.platform || job.arch !== row.architecture) continue
        if (job.version === row.version || job.previousVersion === row.version) {
          return 'Artifact is required by an active Windows agent update'
        }
      }
      const rollbackMachines = this.db.select().from(machines).all()
      if (
        rollbackMachines.some(
          (machine) =>
            machine.agentPreviousVersion === row.version &&
            resolvePlatform({
              platform: machine.platform,
              os: machine.os,
              capabilities: machine.capabilities,
            }) === row.platform,
        )
      ) {
        return 'Artifact is a known rollback target for a machine'
      }
    }
    return null
  }

  remove(id: string): ArtifactDownloadDTO {
    const row = this.db.select().from(artifactDownloads).where(eq(artifactDownloads.id, id)).get()
    if (!row)
      throw new SoftwareUpdateError('artifact_not_found', 'Artifact download not found', 404)
    const protectedReason = this.protectedReason(row)
    if (protectedReason) {
      throw new SoftwareUpdateError('artifact_protected', protectedReason, 409)
    }
    if (row.cachePath && !row.operatorSupplied) {
      const root = resolve(this.config.artifactCacheDir)
      const path = resolve(row.cachePath)
      if (isWithin(root, path) && regularFile(path)) {
        try {
          unlinkSync(path)
        } catch (error) {
          throw new SoftwareUpdateError(
            'artifact_remove_failed',
            `Could not remove cached artifact: ${String(error)}`,
            409,
          )
        }
      }
    }
    this.db
      .update(artifactDownloads)
      .set({
        status: 'removed',
        cachePath: null,
        bytesDownloaded: 0,
        updatedAt: Date.now(),
      })
      .where(eq(artifactDownloads.id, id))
      .run()
    return this.get(id)!
  }

  enforceRetention(retention: number): ArtifactDownloadDTO[] {
    const rows = this.db
      .select()
      .from(artifactDownloads)
      .where(eq(artifactDownloads.status, 'ready'))
      .all()
      .filter((row) => !row.operatorSupplied)
    const groups = new Map<string, DownloadRow[]>()
    for (const row of rows) {
      const key = `${row.component}:${row.platform}:${row.architecture}`
      const list = groups.get(key) ?? []
      list.push(row)
      groups.set(key, list)
    }
    const removed: ArtifactDownloadDTO[] = []
    for (const list of groups.values()) {
      list.sort((a, b) => compareSemVer(b.version, a.version))
      for (const row of list.slice(retention)) {
        if (this.protectedReason(row)) continue
        try {
          removed.push(this.remove(row.id))
        } catch {
          // Protected or file disappeared; leave row intact.
        }
      }
    }
    return removed
  }

  usage(): {
    readyArtifacts: number
    failedArtifacts: number
    totalBytes: number
    pinnedArtifacts: number
  } {
    const rows = this.db.select().from(artifactDownloads).all()
    let totalBytes = 0
    for (const row of rows) {
      if (row.cachePath && regularFile(row.cachePath)) {
        try {
          totalBytes += lstatSync(row.cachePath).size
        } catch {
          // ignore
        }
      }
    }
    return {
      readyArtifacts: rows.filter((row) => row.status === 'ready').length,
      failedArtifacts: rows.filter((row) => row.status === 'failed').length,
      totalBytes,
      pinnedArtifacts: rows.filter((row) => row.pinned).length,
    }
  }

  private async processQueue(): Promise<void> {
    if (this.processing || this.stopped) return
    this.processing = true
    try {
      while (!this.stopped) {
        const availableSlots = MAX_DOWNLOAD_CONCURRENCY - this.active.size
        if (availableSlots <= 0) {
          await Promise.race([...this.active.values()].map(() => Bun.sleep(20)))
          continue
        }
        const queued = this.db
          .select()
          .from(artifactDownloads)
          .where(eq(artifactDownloads.status, 'queued'))
          .all()
          .slice(0, availableSlots)
        if (!queued.length) break
        for (const row of queued) {
          if (this.active.size >= MAX_DOWNLOAD_CONCURRENCY) break
          const controller = new AbortController()
          this.active.set(row.id, controller)
          void this.runDownload(row, controller)
            .catch((error) => {
              this.logger.error('artifact_download_unexpected', {
                id: row.id,
                error: error instanceof Error ? error.message : String(error),
              })
            })
            .finally(() => {
              this.active.delete(row.id)
              this.cancelled.delete(row.id)
              if (!this.stopped) void this.processQueue()
            })
        }
        if (!this.active.size) break
        await Promise.race([...this.active.values()].map(() => Bun.sleep(20)))
      }
    } finally {
      this.processing = false
    }
  }

  private setFailed(id: string, message: string, keepBytes = false): void {
    const row = this.db.select().from(artifactDownloads).where(eq(artifactDownloads.id, id)).get()
    this.db
      .update(artifactDownloads)
      .set({
        status: 'failed',
        error: message.slice(0, 500),
        bytesDownloaded: keepBytes ? (row?.bytesDownloaded ?? 0) : 0,
        updatedAt: Date.now(),
      })
      .where(eq(artifactDownloads.id, id))
      .run()
  }

  private validateDownloadUrl(url: string): URL {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new SoftwareUpdateError('invalid_artifact_url', 'Artifact download URL is invalid', 422)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new SoftwareUpdateError(
        'invalid_artifact_url',
        'Artifact download URL must use http(s)',
        422,
      )
    }
    if (parsed.username || parsed.password) {
      throw new SoftwareUpdateError(
        'invalid_artifact_url',
        'Artifact URL must not embed credentials',
        422,
      )
    }
    if (
      parsed.protocol === 'http:' &&
      this.config.isProduction &&
      !this.config.updateAllowInsecureHttp
    ) {
      throw new SoftwareUpdateError(
        'insecure_artifact_url',
        'Artifact downloads must use https in production',
        422,
      )
    }
    return parsed
  }

  private async fetchFollowingRedirects(startUrl: URL, signal: AbortSignal): Promise<Response> {
    let current = startUrl
    let origin = startUrl.origin
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const response = await fetch(current, {
        redirect: 'manual',
        signal,
        headers: { 'user-agent': 'monitoring-server-software-updates/1' },
      })
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        if (!location)
          throw new Error(`Artifact server returned redirect ${response.status} without location`)
        if (redirects === MAX_REDIRECTS)
          throw new Error('Artifact download exceeded redirect limit')
        const next = new URL(location, current)
        const validated = this.validateDownloadUrl(next.toString())
        if (validated.origin !== origin) {
          // Credentials are never forwarded; cross-origin redirects are only
          // allowed when the new URL still satisfies the secure URL policy.
          origin = validated.origin
        }
        current = validated
        continue
      }
      return response
    }
    throw new Error('Artifact download exceeded redirect limit')
  }

  private async runDownload(row: DownloadRow, controller: AbortController): Promise<void> {
    const startedAt = Date.now()
    if (this.cancelled.has(row.id)) return
    if (row.attempts >= MAX_DOWNLOAD_ATTEMPTS) {
      this.setFailed(row.id, `Retry limit reached (${MAX_DOWNLOAD_ATTEMPTS} attempts)`)
      return
    }
    const current = this.db
      .select()
      .from(artifactDownloads)
      .where(eq(artifactDownloads.id, row.id))
      .get()
    if (current?.status !== 'queued') return
    const attempts = current.attempts + 1
    if (!row.url) {
      this.setFailed(row.id, 'No download URL is available')
      return
    }
    let parsedUrl: URL
    try {
      parsedUrl = this.validateDownloadUrl(row.url)
      const stats = statfsSync(this.config.artifactCacheDir)
      const availableBytes = stats.bavail * stats.bsize
      if (availableBytes < row.sizeBytes + DISK_SAFETY_MARGIN_BYTES) {
        this.setFailed(
          row.id,
          `Insufficient disk space in artifact cache: need ${row.sizeBytes + DISK_SAFETY_MARGIN_BYTES} bytes, available ${availableBytes}`,
        )
        return
      }
    } catch (error) {
      this.setFailed(row.id, error instanceof Error ? error.message : String(error))
      return
    }
    const tempPath = join(this.config.artifactCacheDir, '.tmp', `${row.id}.part`)
    await mkdir(dirname(tempPath), { recursive: true, mode: 0o750 })
    try {
      await rm(tempPath, { force: true })
    } catch {
      // ignore
    }
    this.db
      .update(artifactDownloads)
      .set({
        status: 'downloading',
        attempts,
        bytesDownloaded: 0,
        error: null,
        updatedAt: startedAt,
      })
      .where(eq(artifactDownloads.id, row.id))
      .run()

    const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
    const handle = await open(tempPath, 'w', 0o600)
    try {
      const response = await this.fetchFollowingRedirects(parsedUrl, controller.signal)
      if (!response.ok || !response.body) {
        throw new Error(`Artifact server returned HTTP ${response.status}`)
      }
      const contentLength = response.headers.get('content-length')
      if (contentLength && Number(contentLength) > row.sizeBytes) {
        throw new Error(
          `Artifact response size ${contentLength} exceeds expected size ${row.sizeBytes}`,
        )
      }
      const hash = createHash('sha256')
      const reader = response.body.getReader()
      let total = 0
      let lastProgress = Date.now()
      for (;;) {
        if (this.cancelled.has(row.id)) throw new Error('Cancelled by administrator')
        const { value, done } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > row.sizeBytes) {
          await reader.cancel()
          throw new Error(`Artifact exceeded expected size ${row.sizeBytes} bytes`)
        }
        hash.update(value)
        await handle.write(value)
        if (Date.now() - lastProgress > 100) {
          lastProgress = Date.now()
          this.db
            .update(artifactDownloads)
            .set({ bytesDownloaded: total, updatedAt: Date.now() })
            .where(eq(artifactDownloads.id, row.id))
            .run()
        }
      }
      await handle.close()
      if (this.cancelled.has(row.id)) throw new Error('Cancelled by administrator')
      if (total !== row.sizeBytes) {
        throw new Error(`Artifact size mismatch: expected ${row.sizeBytes}, received ${total}`)
      }
      this.db
        .update(artifactDownloads)
        .set({ status: 'verifying', bytesDownloaded: total, updatedAt: Date.now() })
        .where(eq(artifactDownloads.id, row.id))
        .run()
      const digest = hash.digest('hex')
      if (digest !== row.checksum) {
        throw new Error(`Checksum verification failed for ${row.artifactName}`)
      }
      if (!safeBaseName(row.artifactName)) {
        throw new Error('Artifact filename is unsafe')
      }
      const destination = join(
        this.config.artifactCacheDir,
        row.component,
        row.version,
        `${row.platform}-${row.architecture}`,
        row.artifactName,
      )
      const cacheRoot = resolve(this.config.artifactCacheDir)
      const resolvedDestination = resolve(destination)
      if (!isWithin(cacheRoot, resolvedDestination)) {
        throw new Error('Artifact destination escapes cache directory')
      }
      await mkdir(dirname(destination), { recursive: true, mode: 0o750 })
      await rename(tempPath, destination)
      // Cache artifacts are shared read-only with the optional provisioner
      // worker through the monitoring group; never leave them owner-only.
      await chmod(destination, 0o640)
      const promoted = this.fileFingerprint(destination)
      if (promoted) {
        this.verificationCache.set(destination, {
          fingerprint: promoted.fingerprint,
          checksum: row.checksum,
          sizeBytes: row.sizeBytes,
          ok: true,
        })
      }
      this.db
        .update(artifactDownloads)
        .set({
          status: 'ready',
          cachePath: destination,
          bytesDownloaded: total,
          error: null,
          completedAt: Date.now(),
          updatedAt: Date.now(),
        })
        .where(eq(artifactDownloads.id, row.id))
        .run()
      if (row.component === 'agent') {
        try {
          this.onAgentArtifactReady?.({ ...row, cachePath: destination })
        } catch (error) {
          this.logger.warn('software_updates.agent_release_register_failed', {
            id: row.id,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      this.logger.info('software_updates.artifact_ready', {
        id: row.id,
        component: row.component,
        version: row.version,
        platform: row.platform,
        architecture: row.architecture,
      })
    } catch (error) {
      await handle.close().catch(() => undefined)
      await rm(tempPath, { force: true }).catch(() => undefined)
      const cancelled = this.cancelled.has(row.id)
      const message = cancelled
        ? 'Cancelled by administrator'
        : error instanceof Error
          ? error.message
          : String(error)
      this.setFailed(row.id, message, false)
      this.logger.warn('software_updates.artifact_failed', { id: row.id, error: message })
    } finally {
      clearTimeout(timeout)
    }
  }
}
