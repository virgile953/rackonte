import { createHash, randomUUID, verify } from 'node:crypto'
import { type BigIntStats, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { agentReleases, appSettings, machines, provisioningJobs } from '@monitoring/database'
import type {
  AgentReleaseDTO,
  AgentUpdatePreviewDTO,
  FleetAgentMachineDTO,
} from '@monitoring/protocol'
import type { ReleasePlatform } from '@monitoring/shared/releases.ts'
import {
  channelForVersion,
  compareSemVer,
  isSemVer,
  normalizeReleaseChannel,
} from '@monitoring/shared/semver.ts'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import type { EventBus } from '../events.ts'
import type { Logger } from '../logger.ts'
import { resolvePlatform } from './platform.ts'

interface ReleaseManifestEntry {
  version: string
  arch: string
  checksum: string
  sizeBytes: number
  protocolVersion: number
  buildTimestamp: number
  notes?: string | null
  channel?: string
  artifactFile: string
  platform?: string
}

interface ReleaseManifest {
  releases: ReleaseManifestEntry[]
  signature?: string
}

export const SUPPORTED_AGENT_PROTOCOL_VERSION = 1
const MAX_AGENT_ARTIFACT_BYTES = 512 * 1024 * 1024
const CHECKSUM_PATTERN = /^[a-f0-9]{64}$/
const ARTIFACT_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const VERIFICATION_CACHE_KEY = 'internal.releaseVerificationCache'

interface ValidatedReleaseEntry extends ReleaseManifestEntry {
  channel: string
  notes: string | null
  artifactPath: string
  platform: ReleasePlatform
}

function validateEntryMetadata(raw: unknown): {
  entry?: ReleaseManifestEntry & { platform: ReleasePlatform }
  reason?: string
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { reason: 'not_object' }
  const value = raw as Record<string, unknown>
  if (typeof value.version !== 'string' || value.version.length > 64 || !isSemVer(value.version)) {
    return { reason: 'invalid_version' }
  }
  if (value.arch !== 'amd64' && value.arch !== 'arm64') return { reason: 'unsupported_arch' }
  let platform: ReleasePlatform = 'linux'
  if (value.platform !== undefined && value.platform !== null && value.platform !== '') {
    if (value.platform !== 'linux' && value.platform !== 'windows') {
      return { reason: 'unsupported_platform' }
    }
    platform = value.platform
  }
  if (platform === 'windows' && value.arch !== 'amd64') {
    return { reason: 'unsupported_arch' }
  }
  if (typeof value.checksum !== 'string' || !CHECKSUM_PATTERN.test(value.checksum.toLowerCase())) {
    return { reason: 'invalid_checksum' }
  }
  if (
    typeof value.sizeBytes !== 'number' ||
    !Number.isSafeInteger(value.sizeBytes) ||
    value.sizeBytes <= 0 ||
    value.sizeBytes > MAX_AGENT_ARTIFACT_BYTES
  ) {
    return { reason: 'invalid_size' }
  }
  if (value.protocolVersion !== SUPPORTED_AGENT_PROTOCOL_VERSION) {
    return { reason: 'unsupported_protocol' }
  }
  if (
    typeof value.buildTimestamp !== 'number' ||
    !Number.isSafeInteger(value.buildTimestamp) ||
    value.buildTimestamp <= 0
  ) {
    return { reason: 'invalid_build_timestamp' }
  }
  if (
    typeof value.artifactFile !== 'string' ||
    !ARTIFACT_FILE_PATTERN.test(value.artifactFile) ||
    value.artifactFile.includes('..') ||
    basename(value.artifactFile) !== value.artifactFile
  ) {
    return { reason: 'invalid_artifact_file' }
  }
  const windowsFileName = /\.exe$/i.test(value.artifactFile)
  if ((platform === 'windows') !== windowsFileName) {
    return { reason: 'invalid_artifact_file' }
  }
  if (
    value.notes !== undefined &&
    value.notes !== null &&
    (typeof value.notes !== 'string' || value.notes.length > 4000)
  ) {
    return { reason: 'invalid_notes' }
  }
  let channel: string
  try {
    if (value.channel === undefined || value.channel === null) {
      channel = channelForVersion(value.version)
    } else if (typeof value.channel === 'string') {
      channel = normalizeReleaseChannel(value.channel)
    } else {
      return { reason: 'invalid_channel' }
    }
    const derivedChannel = channelForVersion(value.version)
    if ((channel === 'stable' || channel === 'beta') && channel !== derivedChannel) {
      return { reason: 'invalid_channel' }
    }
  } catch {
    return { reason: 'invalid_channel' }
  }
  return {
    entry: {
      version: value.version,
      arch: value.arch,
      platform,
      checksum: value.checksum.toLowerCase(),
      sizeBytes: value.sizeBytes,
      protocolVersion: value.protocolVersion,
      buildTimestamp: value.buildTimestamp,
      notes: (value.notes as string | null | undefined) ?? null,
      channel,
      artifactFile: value.artifactFile,
    },
  }
}

interface ArtifactVerificationRecord {
  fingerprint: string
  checksum: string
  sizeBytes: number
  verified: boolean
}

function artifactFingerprint(
  artifactPath: string,
): { stats: BigIntStats; fingerprint: string } | null {
  try {
    const stats = lstatSync(artifactPath, { bigint: true })
    if (!stats.isFile() || stats.isSymbolicLink()) return null
    return {
      stats,
      fingerprint: `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
    }
  } catch {
    return null
  }
}

export class AgentReleaseService {
  // Verification is expensive for large agent binaries. syncFromArtifacts verifies
  // artifacts once and records a stat fingerprint; hot read paths such as list()
  // only trust the cached result while the file metadata is unchanged.
  private readonly verificationCache = new Map<string, ArtifactVerificationRecord>()
  private verificationCacheLoaded = false

  constructor(
    private readonly db: import('@monitoring/database').AppDatabase,
    private readonly artifactRoot: string,
    private readonly bus: EventBus,
    private readonly logger: Logger,
    private readonly signingPublicKey?: string,
  ) {
    this.loadVerificationCache()
  }

  private loadVerificationCache(): void {
    if (this.verificationCacheLoaded) return
    this.verificationCacheLoaded = true
    try {
      const row = this.db
        .select({ value: appSettings.value })
        .from(appSettings)
        .where(eq(appSettings.key, VERIFICATION_CACHE_KEY))
        .get()
      if (!row?.value || typeof row.value !== 'object') return
      const entries = (row.value as { entries?: Record<string, unknown> }).entries
      if (!entries || typeof entries !== 'object') return
      for (const [path, raw] of Object.entries(entries)) {
        if (!raw || typeof raw !== 'object') continue
        const value = raw as Record<string, unknown>
        if (
          typeof value.fingerprint === 'string' &&
          typeof value.checksum === 'string' &&
          typeof value.sizeBytes === 'number' &&
          Number.isSafeInteger(value.sizeBytes) &&
          typeof value.verified === 'boolean'
        ) {
          this.verificationCache.set(path, {
            fingerprint: value.fingerprint,
            checksum: value.checksum,
            sizeBytes: value.sizeBytes,
            verified: value.verified,
          })
        }
      }
    } catch {
      // A corrupt or unavailable cache is ignored and rebuilt from artifacts.
    }
  }

  private persistVerificationCache(): void {
    try {
      const entries: Record<string, ArtifactVerificationRecord> = {}
      for (const [path, record] of this.verificationCache) entries[path] = record
      const value = { version: 1, entries }
      const now = Date.now()
      this.db
        .insert(appSettings)
        .values({ key: VERIFICATION_CACHE_KEY, value, updatedAt: now, updatedBy: null })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: { value, updatedAt: now, updatedBy: null },
        })
        .run()
    } catch (error) {
      this.logger.warn('agent_release_verification_cache_persist_failed', {
        error: String(error),
      })
    }
  }

  async syncFromArtifacts(): Promise<number> {
    this.loadVerificationCache()
    const manifestPath = join(this.artifactRoot, 'manifest.json')
    if (!existsSync(manifestPath)) return 0
    let manifest: ReleaseManifest
    try {
      const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.logger.warn('agent_release_manifest_invalid', { reason: 'not_object' })
        return 0
      }
      manifest = parsed as ReleaseManifest
    } catch (error) {
      this.logger.warn('agent_release_manifest_invalid', { error: String(error) })
      return 0
    }
    if (!Array.isArray(manifest.releases)) {
      this.logger.warn('agent_release_manifest_invalid', { reason: 'releases_not_array' })
      return 0
    }
    if (!this.verifyManifest(manifest)) {
      this.logger.error('agent_release_manifest_untrusted')
      return 0
    }
    const seen = new Set<string>()
    const validEntries: ValidatedReleaseEntry[] = []
    let verificationCacheChanged = false
    for (const raw of manifest.releases as unknown[]) {
      const validated = validateEntryMetadata(raw)
      if (!validated.entry) {
        const summary = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
        this.logger.warn('agent_release_entry_invalid', {
          reason: validated.reason,
          version: typeof summary.version === 'string' ? summary.version : null,
          arch: typeof summary.arch === 'string' ? summary.arch : null,
        })
        continue
      }
      const entry = validated.entry
      const identity = `${entry.version}:${entry.platform}:${entry.arch}`
      if (seen.has(identity)) {
        this.logger.error('agent_release_manifest_duplicate', {
          version: entry.version,
          platform: entry.platform,
          arch: entry.arch,
        })
        continue
      }
      seen.add(identity)
      const artifactPath = this.resolveArtifactPath(entry.artifactFile)
      if (!artifactPath) {
        this.logger.warn('agent_release_artifact_invalid_path', {
          version: entry.version,
          platform: entry.platform,
          arch: entry.arch,
        })
        continue
      }
      const before = artifactFingerprint(artifactPath)
      if (!before) {
        this.logger.warn('agent_release_artifact_missing', {
          version: entry.version,
          arch: entry.arch,
        })
        continue
      }
      if (!before.stats.isFile() || before.stats.isSymbolicLink()) {
        this.logger.error('agent_release_artifact_not_regular_file', {
          version: entry.version,
          arch: entry.arch,
        })
        continue
      }
      if (before.stats.size !== BigInt(entry.sizeBytes)) {
        this.logger.error('agent_release_artifact_size_mismatch', {
          version: entry.version,
          platform: entry.platform,
          arch: entry.arch,
          expected: entry.sizeBytes,
          actual: Number(before.stats.size),
        })
        continue
      }
      const cached = this.verificationCache.get(artifactPath)
      const cacheHit =
        cached?.verified === true &&
        cached.checksum === entry.checksum &&
        cached.sizeBytes === entry.sizeBytes &&
        cached.fingerprint === before.fingerprint
      if (!cacheHit) {
        const data = await readFile(artifactPath)
        const actual = createHash('sha256').update(data).digest('hex')
        if (actual !== entry.checksum) {
          this.logger.error('agent_release_checksum_mismatch', {
            version: entry.version,
            arch: entry.arch,
          })
          continue
        }
        const after = artifactFingerprint(artifactPath)
        if (!after || after.fingerprint !== before.fingerprint) {
          this.logger.error('agent_release_artifact_changed', {
            version: entry.version,
            arch: entry.arch,
          })
          continue
        }
        this.verificationCache.set(artifactPath, {
          fingerprint: after.fingerprint,
          checksum: entry.checksum,
          sizeBytes: entry.sizeBytes,
          verified: true,
        })
        verificationCacheChanged = true
      }
      validEntries.push({
        ...entry,
        notes: entry.notes ?? null,
        channel: entry.channel ?? 'stable',
        platform: entry.platform,
        artifactPath,
      })
    }
    if (verificationCacheChanged) this.persistVerificationCache()
    let synced = 0
    for (const entry of validEntries) {
      await this.db
        .insert(agentReleases)
        .values({
          id: randomUUID(),
          version: entry.version,
          arch: entry.arch,
          platform: entry.platform,
          checksum: entry.checksum,
          sizeBytes: entry.sizeBytes,
          protocolVersion: entry.protocolVersion,
          buildTimestamp: entry.buildTimestamp,
          notes: entry.notes ?? null,
          channel: entry.channel ?? 'stable',
          artifactPath: entry.artifactPath,
          manifest: JSON.stringify({ ...entry, artifactFile: basename(entry.artifactFile) }),
        })
        .onConflictDoUpdate({
          target: [agentReleases.version, agentReleases.platform, agentReleases.arch],
          set: {
            checksum: entry.checksum,
            sizeBytes: entry.sizeBytes,
            protocolVersion: entry.protocolVersion,
            buildTimestamp: entry.buildTimestamp,
            artifactPath: entry.artifactPath,
            notes: entry.notes ?? null,
            channel: entry.channel ?? 'stable',
            manifest: JSON.stringify({ ...entry, artifactFile: basename(entry.artifactFile) }),
          },
        })
      synced += 1
    }
    if (synced > 0) {
      this.bus.emit('agent.release.changed', { releaseId: randomUUID() })
      this.logger.info('agent_releases_synced', { count: synced })
    }
    return synced
  }

  listDatabaseRowsForLocalSource() {
    return this.db.select().from(agentReleases).all()
  }

  /**
   * Registers an artifact already downloaded and verified by the software
   * update cache so the existing rollout and provisioning worker can deploy
   * it without a second updater implementation.
   */
  registerVerifiedArtifact(input: {
    version: string
    arch: 'amd64' | 'arm64'
    platform?: ReleasePlatform
    checksum: string
    sizeBytes: number
    protocolVersion: number
    buildTimestamp: number
    notes: string | null
    channel: string
    artifactFile: string
    artifactPath: string
  }): void {
    if (!isSemVer(input.version) || input.version.startsWith('v')) {
      throw new Error(`Invalid agent release version: ${input.version}`)
    }
    if (
      !ARTIFACT_FILE_PATTERN.test(input.artifactFile) ||
      input.artifactFile.includes('..') ||
      basename(input.artifactFile) !== input.artifactFile
    ) {
      throw new Error('Invalid agent artifact filename')
    }
    if (process.env.NODE_ENV === 'production' && !this.signingPublicKey) {
      throw new Error('AGENT_SIGNING_PUBLIC_KEY is required to register verified agent releases')
    }
    const platform: ReleasePlatform = input.platform ?? 'linux'
    if (platform !== 'linux' && platform !== 'windows') {
      throw new Error(`Unsupported agent release platform: ${String(platform)}`)
    }
    if ((platform === 'windows') !== /\.exe$/i.test(input.artifactFile)) {
      throw new Error(`Invalid agent artifact filename for ${platform}`)
    }
    const channel =
      input.channel === 'beta' || input.channel === 'legacy' ? input.channel : 'stable'
    const manifest = JSON.stringify({
      version: input.version,
      arch: input.arch,
      platform,
      checksum: input.checksum.toLowerCase(),
      sizeBytes: input.sizeBytes,
      protocolVersion: input.protocolVersion,
      buildTimestamp: input.buildTimestamp,
      notes: input.notes,
      channel,
      artifactFile: basename(input.artifactFile),
      source: 'verified-artifact-cache',
    })
    this.db
      .insert(agentReleases)
      .values({
        id: randomUUID(),
        version: input.version,
        arch: input.arch,
        platform,
        checksum: input.checksum.toLowerCase(),
        sizeBytes: input.sizeBytes,
        protocolVersion: input.protocolVersion,
        buildTimestamp: input.buildTimestamp,
        notes: input.notes,
        channel,
        artifactPath: input.artifactPath,
        manifest,
      })
      .onConflictDoUpdate({
        target: [agentReleases.version, agentReleases.platform, agentReleases.arch],
        set: {
          checksum: input.checksum.toLowerCase(),
          sizeBytes: input.sizeBytes,
          protocolVersion: input.protocolVersion,
          buildTimestamp: input.buildTimestamp,
          notes: input.notes,
          channel,
          artifactPath: input.artifactPath,
          manifest,
        },
      })
      .run()
    this.verificationCache.delete(input.artifactPath)
    this.bus.emit('agent.release.changed', { releaseId: randomUUID() })
  }

  resolveArtifactPath(artifactFile: string): string | null {
    if (
      !ARTIFACT_FILE_PATTERN.test(artifactFile) ||
      artifactFile.includes('..') ||
      basename(artifactFile) !== artifactFile
    ) {
      return null
    }
    try {
      const root = realpathSync(this.artifactRoot)
      const candidate = resolve(root, artifactFile)
      if (!candidate.startsWith(`${root}${sep}`)) return null
      const stats = lstatSync(candidate)
      if (!stats.isFile() || stats.isSymbolicLink()) return null
      const real = realpathSync(candidate)
      if (!real.startsWith(`${root}${sep}`)) return null
      return real
    } catch {
      return null
    }
  }

  verifyArtifact(release: { artifactPath: string; checksum: string; sizeBytes: number }): boolean {
    this.loadVerificationCache()
    try {
      const before = artifactFingerprint(release.artifactPath)
      if (!before || before.stats.size !== BigInt(release.sizeBytes)) {
        this.verificationCache.delete(release.artifactPath)
        return false
      }
      const data = readFileSync(release.artifactPath)
      const verified =
        data.byteLength === release.sizeBytes &&
        createHash('sha256').update(data).digest('hex') === release.checksum
      const after = artifactFingerprint(release.artifactPath)
      if (!after || after.fingerprint !== before.fingerprint) {
        this.verificationCache.delete(release.artifactPath)
        return false
      }
      this.verificationCache.set(release.artifactPath, {
        fingerprint: after.fingerprint,
        checksum: release.checksum,
        sizeBytes: release.sizeBytes,
        verified,
      })
      this.persistVerificationCache()
      return verified
    } catch {
      this.verificationCache.delete(release.artifactPath)
      return false
    }
  }

  isArtifactVerified(release: {
    artifactPath: string
    checksum: string
    sizeBytes: number
  }): boolean {
    this.loadVerificationCache()
    const cached = this.verificationCache.get(release.artifactPath)
    if (
      !cached?.verified ||
      cached.checksum !== release.checksum ||
      cached.sizeBytes !== release.sizeBytes
    ) {
      return false
    }
    const current = artifactFingerprint(release.artifactPath)
    return Boolean(
      current &&
        current.fingerprint === cached.fingerprint &&
        current.stats.size === BigInt(release.sizeBytes),
    )
  }

  private verifyManifest(manifest: ReleaseManifest): boolean {
    if (!this.signingPublicKey) {
      if (process.env.NODE_ENV === 'production') {
        this.logger.error('agent_release_public_key_missing')
        return false
      }
      this.logger.warn('agent_release_manifest_unsigned_dev')
      return true
    }
    if (typeof manifest.signature !== 'string' || manifest.signature.length === 0) {
      this.logger.error('agent_release_signature_missing')
      return false
    }
    try {
      const signature = Buffer.from(manifest.signature, 'base64')
      if (signature.length !== 64) {
        this.logger.error('agent_release_signature_malformed')
        return false
      }
      const value = this.signingPublicKey.trim()
      const key =
        value.includes('BEGIN PUBLIC KEY') || value.includes('BEGIN ED25519')
          ? value.replace(/\\n/g, '\n')
          : readFileSync(value, 'utf8')
      const valid = verify(null, Buffer.from(JSON.stringify(manifest.releases)), key, signature)
      if (!valid) this.logger.error('agent_release_signature_invalid')
      return valid
    } catch (error) {
      this.logger.error('agent_release_signature_error', { error: String(error) })
      return false
    }
  }

  list(): AgentReleaseDTO[] {
    const releases = this.db
      .select()
      .from(agentReleases)
      .all()
      .sort((a, b) => {
        const version = compareVersions(b.version, a.version)
        return version !== 0 ? version : b.buildTimestamp - a.buildTimestamp
      })
    const fleet = this.fleet()
    return releases.map((release) => {
      const releasePlatform = normalizeReleasePlatform(release.platform)
      const installed = fleet.filter(
        (machine) =>
          machine.agentVersion === release.version &&
          normalizeArch(machine.architecture) === release.arch &&
          machine.platform === releasePlatform,
      ).length
      const failedUpdates =
        this.db
          .select({ count: sql<number>`count(*)` })
          .from(provisioningJobs)
          .where(
            and(
              eq(provisioningJobs.releaseId, release.id),
              eq(provisioningJobs.type, 'update'),
              eq(provisioningJobs.status, 'failed'),
            ),
          )
          .get()?.count ?? 0
      const latest = this.latestCompatible(release.arch, 1, releasePlatform)
      return {
        id: release.id,
        version: release.version,
        arch: release.arch,
        platform: releasePlatform,
        checksum: release.checksum,
        sizeBytes: release.sizeBytes,
        protocolVersion: release.protocolVersion,
        buildTimestamp: release.buildTimestamp,
        notes: release.notes,
        channel: release.channel,
        createdAt: release.createdAt,
        installedMachines: installed,
        verified: this.isArtifactVerified(release),
        outdatedMachines:
          latest?.id === release.id
            ? fleet.filter(
                (machine) =>
                  machine.updateAvailable &&
                  normalizeArch(machine.architecture) === release.arch &&
                  resolvePlatform(machine) === releasePlatform,
              ).length
            : 0,
        failedUpdates,
      }
    })
  }

  signedManifest(): string | null {
    const manifestPath = join(this.artifactRoot, 'manifest.json')
    if (!existsSync(manifestPath)) return null
    try {
      const raw = readFileSync(manifestPath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      const manifest = parsed as ReleaseManifest
      if (!Array.isArray(manifest.releases)) return null
      if (!this.verifyManifest(manifest)) return null
      return raw
    } catch {
      return null
    }
  }

  releaseForVersion(
    version: string,
    arch: string,
    platform: ReleasePlatform = 'linux',
    protocolVersion = 1,
  ) {
    // Explicitly pinned versions may target beta/legacy channels as well as
    // stable; only the unversioned "latest" lookup is restricted to stable.
    return this.db
      .select()
      .from(agentReleases)
      .where(
        and(
          eq(agentReleases.version, version),
          eq(agentReleases.arch, normalizeArch(arch) ?? arch),
          eq(agentReleases.platform, platform),
          eq(agentReleases.protocolVersion, protocolVersion),
        ),
      )
      .get()
  }

  latestCompatible(arch: string, protocolVersion = 1, platform: ReleasePlatform = 'linux') {
    return this.db
      .select()
      .from(agentReleases)
      .where(
        and(
          eq(agentReleases.arch, normalizeArch(arch) ?? arch),
          eq(agentReleases.platform, platform),
          eq(agentReleases.channel, 'stable'),
          eq(agentReleases.protocolVersion, protocolVersion),
        ),
      )
      .all()
      .sort((a, b) => compareVersions(b.version, a.version))[0]
  }

  fleet(): FleetAgentMachineDTO[] {
    const machineRows = this.db.select().from(machines).all()
    const active = this.db
      .select()
      .from(provisioningJobs)
      .where(inArray(provisioningJobs.status, ['queued', 'retrying', 'running']))
      .all()
    const updates = this.db
      .select()
      .from(provisioningJobs)
      .where(eq(provisioningJobs.type, 'update'))
      .orderBy(desc(provisioningJobs.createdAt))
      .all()
    return machineRows.map((machine) => {
      const platform = resolvePlatform({
        platform: machine.platform,
        os: machine.os,
        capabilities: machine.capabilities,
      })
      const latest = this.latestCompatible(machine.architecture ?? '', 1, platform)
      const activeJob = active.find((job) => job.machineId === machine.id)
      const lastUpdate = updates.find((job) => job.machineId === machine.id)
      return {
        machineId: machine.id,
        displayName: machine.displayName,
        hostname: machine.hostname,
        status: machine.status,
        provider: machine.provider,
        category: machine.category,
        tags: machine.tags,
        architecture: machine.architecture,
        platform,
        agentVersion: machine.agentVersion,
        protocolVersion: machine.protocolVersion,
        latestCompatibleReleaseId: latest?.id ?? null,
        latestCompatibleVersion: latest?.version ?? null,
        updateAvailable: Boolean(
          latest &&
            machine.agentVersion &&
            compareVersions(latest.version, machine.agentVersion) > 0,
        ),
        managementEnabled: machine.managementEnabled,
        sshConfigured: Boolean(
          platform === 'linux' &&
            machine.managementEnabled &&
            machine.sshHost &&
            machine.sshUsername &&
            machine.sshCredentialRef &&
            machine.sshHostKeyFingerprint,
        ),
        activeJobId: activeJob?.id ?? null,
        activeJobStatus: activeJob?.status ?? null,
        lastUpdateStatus: lastUpdate?.status ?? null,
        lastUpdateAt: lastUpdate?.finishedAt ?? lastUpdate?.createdAt ?? null,
      }
    })
  }

  preview(input: { releaseId: string; machineIds?: string[] }): AgentUpdatePreviewDTO {
    const release = this.get(input.releaseId)
    if (!release) throw new Error('release_not_found')
    const fleet = this.fleet()
    const selected = input.machineIds?.length
      ? fleet.filter((machine) => input.machineIds?.includes(machine.machineId))
      : fleet
    const eligible: FleetAgentMachineDTO[] = []
    const ineligible: Array<FleetAgentMachineDTO & { reason: string }> = []
    const offline: FleetAgentMachineDTO[] = []
    const releasePlatform = normalizeReleasePlatform(release.platform)
    for (const machine of selected) {
      if (
        normalizeArch(machine.architecture) !== release.arch ||
        machine.platform !== releasePlatform
      ) {
        ineligible.push({
          ...machine,
          reason: `Requires ${releasePlatform}/${release.arch} agent`,
        })
      } else if (machine.protocolVersion !== release.protocolVersion) {
        ineligible.push({
          ...machine,
          reason: `Incompatible protocol v${machine.protocolVersion ?? '?'}`,
        })
      } else if (machine.activeJobId) {
        ineligible.push({ ...machine, reason: 'Another operation is active' })
      } else if (!machine.sshConfigured) {
        ineligible.push({ ...machine, reason: 'SSH management is not configured' })
      } else if (machine.status !== 'online' && machine.status !== 'degraded') {
        offline.push(machine)
      } else {
        eligible.push(machine)
      }
    }
    return {
      release: this.list().find((row) => row.id === release.id) as AgentReleaseDTO,
      eligible,
      ineligible,
      offline,
      canaryMachineId: eligible[0]?.machineId ?? null,
    }
  }

  get(id: string) {
    return this.db.select().from(agentReleases).where(eq(agentReleases.id, id)).get()
  }

  latest(arch: string, platform: ReleasePlatform = 'linux') {
    return this.latestCompatible(arch, 1, platform)
  }
}

export function normalizeReleasePlatform(platform: string | null | undefined): ReleasePlatform {
  return platform === 'windows' ? 'windows' : 'linux'
}

export function normalizeArch(arch: string | null | undefined): string | null {
  if (!arch) return null
  if (arch === 'x86_64' || arch === 'x64' || arch === 'amd64') return 'amd64'
  if (arch === 'aarch64' || arch === 'arm64') return 'arm64'
  return arch
}

/** Numeric semantic-version comparison; never lexical. */
export function compareVersions(a: string, b: string): number {
  try {
    return compareSemVer(a, b)
  } catch {
    return a.localeCompare(b)
  }
}
