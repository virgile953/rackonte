import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import type { AppDatabase } from '@monitoring/database'
import { artifactDownloads, releaseCatalogCache, releaseCatalogEntries } from '@monitoring/database'
import type {
  ReleaseCatalogEntry,
  ReleaseCatalogEnvelope,
  ReleasePlatform,
} from '@monitoring/shared/releases.ts'
import { eq } from 'drizzle-orm'
import type { AppConfig } from '../../config.ts'
import type { Logger } from '../../logger.ts'
import type { AgentReleaseService } from '../releases.ts'
import { verifyCatalogEnvelope } from './catalog.ts'
import type { ArtifactCacheService } from './downloads.ts'
import { SoftwareUpdateError } from './errors.ts'
import type { EffectiveSettings, SoftwareUpdateSettingsService } from './settings.ts'

const MAX_CATALOG_BYTES = 1024 * 1024
const MAX_REDIRECTS = 3
const FETCH_TIMEOUT_MS = 10_000

export interface DiscoveryResult {
  sourceId: string
  sourceName: string
  fetched: boolean
  conditional: boolean
  releases: number
}

function sourceIdFor(effective: EffectiveSettings): string {
  if (effective.effectiveSource === 'local') return 'local'
  if (!effective.sourceUrl) return `source:${effective.activeSource}`
  const digest = createHash('sha256').update(effective.sourceUrl).digest('hex').slice(0, 16)
  return `${effective.effectiveSource}:${digest}`
}

export class SoftwareUpdateDiscoveryService {
  private inFlight: Promise<DiscoveryResult> | null = null
  private consecutiveFailures = 0

  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly settings: SoftwareUpdateSettingsService,
    private readonly cache: ArtifactCacheService,
    private readonly releases: AgentReleaseService,
    private readonly logger: Logger,
  ) {}

  currentSourceId(): string {
    if (this.config.demoMode) return 'demo'
    return sourceIdFor(this.settings.effective())
  }

  private verifiedLocalCatalogMetadata(): string | null {
    const localPath = join(this.config.artifactsDir, 'release-catalog.json')
    if (!existsSync(localPath)) return null
    try {
      const raw = readFileSync(localPath, 'utf8')
      verifyCatalogEnvelope(JSON.parse(raw), this.config.releaseCatalogPublicKey)
      return raw
    } catch {
      return null
    }
  }

  /**
   * Verified signed catalog envelopes in source precedence order. When a
   * remote source is active its cached envelope comes first, followed by a
   * verified local catalog and other verified cached remote envelopes. Each
   * envelope is independently verified before being exposed.
   */
  signedCatalogMetadataCandidates(): string[] {
    const local = this.verifiedLocalCatalogMetadata()
    const cached = this.db
      .select()
      .from(releaseCatalogCache)
      .all()
      .flatMap((row) => {
        try {
          verifyCatalogEnvelope(JSON.parse(row.catalogJson), this.config.releaseCatalogPublicKey)
          return [{ sourceId: row.sourceId, raw: row.catalogJson, fetchedAt: row.fetchedAt }]
        } catch {
          return []
        }
      })
    let effectiveSource: EffectiveSettings['effectiveSource'] = 'local'
    let activeSourceId = 'local'
    if (this.config.demoMode) {
      activeSourceId = 'demo'
    } else {
      const effective = this.settings.effective()
      effectiveSource = effective.effectiveSource
      activeSourceId = sourceIdFor({
        ...effective,
        effectiveSource:
          effective.effectiveSource === 'offline'
            ? effective.activeSource
            : effective.effectiveSource,
      })
    }
    const activeCached = cached.find((row) => row.sourceId === activeSourceId)
    const otherCached = cached
      .filter((row) => row !== activeCached)
      .sort((left, right) => right.fetchedAt - left.fetchedAt)
    const ordered: string[] = []
    if (effectiveSource === 'local') {
      if (local) ordered.push(local)
      if (activeCached) ordered.push(activeCached.raw)
      for (const row of otherCached) ordered.push(row.raw)
    } else {
      if (activeCached) ordered.push(activeCached.raw)
      if (local) ordered.push(local)
      for (const row of otherCached) ordered.push(row.raw)
    }
    return [...new Set(ordered)]
  }

  signedCatalogMetadata(): string | null {
    return this.signedCatalogMetadataCandidates()[0] ?? null
  }

  listStoredEntries(sourceId?: string): ReleaseCatalogEntry[] {
    const source = sourceId ?? this.currentSourceId()
    return this.db
      .select()
      .from(releaseCatalogEntries)
      .where(eq(releaseCatalogEntries.sourceId, source))
      .all()
      .map((row) => JSON.parse(row.catalogJson) as ReleaseCatalogEntry)
  }

  private replaceEntries(
    sourceId: string,
    entries: ReleaseCatalogEntry[],
    verifiedAt: number,
  ): void {
    this.db.transaction((tx) => {
      tx.delete(releaseCatalogEntries).where(eq(releaseCatalogEntries.sourceId, sourceId)).run()
      for (const entry of entries) {
        const artifactChecksum = entry.artifacts[0]?.checksum ?? ''
        const id = `${sourceId}:${entry.component}:${entry.version}`
        tx.insert(releaseCatalogEntries)
          .values({
            id,
            sourceId,
            component: entry.component,
            version: entry.version,
            channel: entry.channel,
            releaseId: entry.releaseId,
            publishedAt: entry.publishedAt,
            sourceRevision: entry.sourceRevision || null,
            notes: entry.notes,
            minimumServerVersion: entry.minimumServerVersion,
            protocolMin: entry.protocolRange?.minimum ?? null,
            protocolMax: entry.protocolRange?.maximum ?? null,
            databaseMigration: entry.databaseMigration,
            upgradeNotes: entry.upgradeNotes,
            rollbackNotes: entry.rollbackNotes,
            catalogJson: JSON.stringify(entry),
            verifiedAt,
            updatedAt: verifiedAt,
          })
          .run()
        void artifactChecksum
      }
    })
  }

  async importLocalArtifacts(effective: EffectiveSettings): Promise<DiscoveryResult> {
    this.settings.recordAttempt(Date.now())
    try {
      const result = await this.checkLocal(effective)
      this.settings.recordSuccess(Date.now())
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.settings.recordFailure(Date.now(), message)
      throw error
    }
  }

  async checkNow(input: { manual?: boolean } = {}): Promise<DiscoveryResult> {
    if (this.inFlight) return this.inFlight
    const task = this.runCheck(input)
    this.inFlight = task.finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  private async runCheck(input: { manual?: boolean }): Promise<DiscoveryResult> {
    const started = Date.now()
    this.settings.recordAttempt(started)
    try {
      const result = await this.performCheck()
      this.consecutiveFailures = 0
      this.settings.recordSuccess(Date.now())
      this.logger.info('software_updates.discovery_success', {
        sourceId: result.sourceId,
        releases: result.releases,
        manual: Boolean(input.manual),
      })
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.consecutiveFailures += 1
      const row = this.settings.ensureRow()
      const baseInterval = Math.max(row.checkIntervalMinutes * 60_000, 60_000)
      const retryDelay = Math.min(
        24 * 60 * 60_000,
        baseInterval * 2 ** (this.consecutiveFailures - 1),
      )
      this.settings.recordFailure(Date.now(), message, retryDelay)
      this.logger.warn('software_updates.discovery_failed', {
        error: message,
        manual: Boolean(input.manual),
        consecutiveFailures: this.consecutiveFailures,
        retryDelayMs: retryDelay,
      })
      if (error instanceof SoftwareUpdateError) throw error
      throw new SoftwareUpdateError('discovery_failed', message, 502)
    }
  }

  private async performCheck(): Promise<DiscoveryResult> {
    if (this.config.demoMode) {
      const entries = this.ensureDemoData()
      return {
        sourceId: 'demo',
        sourceName: 'Demonstration synthetic releases',
        fetched: false,
        conditional: false,
        releases: entries.length,
      }
    }
    const row = this.settings.ensureRow()
    if (!row.enabled) {
      throw new SoftwareUpdateError(
        'discovery_disabled',
        'Automatic update discovery is disabled in settings',
        409,
      )
    }
    const effective = this.settings.effective()
    if (effective.effectiveSource === 'offline') {
      throw new SoftwareUpdateError(
        'offline_mode',
        'Offline mode is enabled; remote update discovery was not attempted. Last verified catalog entries remain available.',
        409,
      )
    }
    if (effective.effectiveSource === 'local') return this.checkLocal(effective)
    return this.checkRemote(effective)
  }

  private localAgentEntries(): ReleaseCatalogEntry[] {
    let artifactRoot: string
    try {
      artifactRoot = realpathSync(this.config.artifactsDir)
    } catch {
      return []
    }
    const rows = this.releases.listDatabaseRowsForLocalSource?.() ?? []
    const grouped = new Map<string, ReleaseCatalogEntry>()
    for (const row of rows) {
      let pathInside = false
      try {
        const real = realpathSync(row.artifactPath)
        pathInside = real === artifactRoot || real.startsWith(`${artifactRoot}${sep}`)
      } catch {
        pathInside = false
      }
      if (!pathInside) continue
      if (row.arch !== 'amd64' && row.arch !== 'arm64') continue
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
          protocolRange: { minimum: row.protocolVersion, maximum: row.protocolVersion },
          databaseMigration: null,
          upgradeNotes: null,
          rollbackNotes: null,
        }
        grouped.set(key, entry)
      }
      let artifactFile: string | null = null
      try {
        const parsed = JSON.parse(row.manifest ?? '{}') as { artifactFile?: unknown }
        if (typeof parsed.artifactFile === 'string' && parsed.artifactFile) {
          artifactFile = parsed.artifactFile
        }
      } catch {
        artifactFile = null
      }
      if (!artifactFile || !row.artifactPath) continue
      if (row.arch !== 'amd64' && row.arch !== 'arm64') continue
      if (!entry.platforms.includes(platform)) entry.platforms.push(platform)
      if (!entry.architectures.includes(row.arch)) entry.architectures.push(row.arch)
      entry.artifacts.push({
        id: `${artifactFile}-${platform}-${row.arch}`,
        name: artifactFile,
        platform,
        architecture: row.arch,
        checksum: row.checksum,
        sizeBytes: row.sizeBytes,
        artifactFile,
      })
    }
    return [...grouped.values()]
  }

  private async localServerEntries(): Promise<ReleaseCatalogEntry[]> {
    const catalogPath = join(this.config.artifactsDir, 'release-catalog.json')
    if (!existsSync(catalogPath)) return []
    const raw = JSON.parse(await readFile(catalogPath, 'utf8')) as unknown
    const { payload } = verifyCatalogEnvelope(raw, this.config.releaseCatalogPublicKey)
    return payload.releases
  }

  private async checkLocal(effective: EffectiveSettings): Promise<DiscoveryResult> {
    try {
      await this.releases.syncFromArtifacts()
    } catch (error) {
      this.logger.warn('software_updates.local_sync_failed', { error: String(error) })
      throw new SoftwareUpdateError(
        'local_artifacts_invalid',
        `Local signed agent artifacts could not be verified: ${error instanceof Error ? error.message : String(error)}`,
        422,
      )
    }
    const agentEntries = this.localAgentEntries()
    let serverEntries: ReleaseCatalogEntry[] = []
    try {
      serverEntries = await this.localServerEntries()
    } catch (error) {
      if (error instanceof SoftwareUpdateError) throw error
      throw new SoftwareUpdateError(
        'local_catalog_invalid',
        `Local signed release catalog is invalid: ${error instanceof Error ? error.message : String(error)}`,
        422,
      )
    }
    const entries = [
      ...agentEntries,
      ...serverEntries.filter((entry) => entry.component === 'server'),
    ]
    const verifiedAt = Date.now()
    this.replaceEntries('local', entries, verifiedAt)
    this.cache.registerLocalAgentEntries({
      sourceId: 'local',
      operatorArtifactRoot: this.config.artifactsDir,
      rows: (this.releases.listDatabaseRowsForLocalSource?.() ?? []).flatMap((row) => {
        let artifactFile: string | null = null
        try {
          const parsed = JSON.parse(row.manifest ?? '{}') as { artifactFile?: unknown }
          if (typeof parsed.artifactFile === 'string' && parsed.artifactFile) {
            artifactFile = parsed.artifactFile
          }
        } catch {
          artifactFile = null
        }
        return artifactFile && row.artifactPath ? [{ ...row, artifactFile }] : []
      }),
    })
    for (const entry of entries) {
      const registered = this.cache.registerCatalogEntry({
        sourceId: 'local',
        entry,
        baseUrl: null,
        operatorArtifactRoot: this.config.artifactsDir,
      })
      if (entry.component === 'agent') {
        for (const artifact of registered) {
          if (artifact.status !== 'ready' || !artifact.filePresent) continue
          const path = join(this.config.artifactCacheDir, artifact.cacheFilePath ?? '')
          const operatorPath = resolve(this.config.artifactsDir, artifact.artifactName)
          void path
          this.registerLocalAgentArtifact(
            entry,
            artifact.platform,
            artifact.architecture,
            artifact.artifactName,
            operatorPath,
          )
        }
      }
    }
    return {
      sourceId: 'local',
      sourceName: effective.sourceName,
      fetched: true,
      conditional: false,
      releases: entries.length,
    }
  }

  private registerLocalAgentArtifact(
    entry: ReleaseCatalogEntry,
    platform: string,
    architecture: string,
    artifactName: string,
    artifactPath: string,
  ): void {
    if (architecture !== 'amd64' && architecture !== 'arm64') return
    if (platform !== 'linux' && platform !== 'windows') return
    const artifact = entry.artifacts.find(
      (item) => item.platform === platform && item.architecture === architecture,
    )
    const checksum = artifact?.checksum
    if (!artifact || !checksum) return
    try {
      this.releases.registerVerifiedArtifact({
        version: entry.version,
        arch: architecture,
        platform: platform as ReleasePlatform,
        checksum,
        sizeBytes: artifact.sizeBytes,
        protocolVersion: entry.protocolRange?.maximum ?? 1,
        buildTimestamp: entry.publishedAt,
        notes: entry.notes,
        channel: entry.channel,
        artifactFile: artifactName,
        artifactPath,
      })
    } catch (error) {
      this.logger.warn('software_updates.local_agent_register_failed', {
        version: entry.version,
        error: String(error),
      })
    }
  }

  private validateRemoteUrl(url: string): URL {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new SoftwareUpdateError('invalid_source_url', 'Release source URL is invalid', 422)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new SoftwareUpdateError(
        'invalid_source_url',
        'Release source URL must use http(s)',
        422,
      )
    }
    if (parsed.username || parsed.password) {
      throw new SoftwareUpdateError(
        'invalid_source_url',
        'Release source URL must not embed credentials',
        422,
      )
    }
    if (
      parsed.protocol === 'http:' &&
      this.config.isProduction &&
      !this.config.updateAllowInsecureHttp
    ) {
      throw new SoftwareUpdateError(
        'insecure_source_url',
        'Release source URL must use https in production',
        422,
      )
    }
    return parsed
  }

  private async fetchCatalog(
    url: URL,
    sourceId: string,
  ): Promise<{
    envelope: ReleaseCatalogEnvelope
    fetched: boolean
  }> {
    const cached = this.db
      .select()
      .from(releaseCatalogCache)
      .where(eq(releaseCatalogCache.sourceId, sourceId))
      .get()
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'monitoring-server-software-updates/1',
    }
    if (cached?.etag) headers['if-none-match'] = cached.etag
    if (cached?.lastModified) headers['if-modified-since'] = cached.lastModified
    let current = url
    let response: Response | null = null
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      response = await fetch(current, {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        const location = response.headers.get('location')
        if (!location) {
          throw new SoftwareUpdateError(
            'source_redirect_invalid',
            `Release source returned redirect ${response.status} without a location`,
            502,
          )
        }
        if (redirects === MAX_REDIRECTS) {
          throw new SoftwareUpdateError(
            'source_redirect_limit',
            'Release source exceeded redirect limit',
            502,
          )
        }
        current = this.validateRemoteUrl(new URL(location, current).toString())
        continue
      }
      break
    }
    if (!response)
      throw new SoftwareUpdateError('source_unavailable', 'Release source did not respond', 502)
    if (response.status === 304 && cached) {
      const raw = JSON.parse(cached.catalogJson) as unknown
      const { envelope } = verifyCatalogEnvelope(raw, this.config.releaseCatalogPublicKey)
      return { envelope, fetched: false }
    }
    if (!response.ok) {
      throw new SoftwareUpdateError(
        'source_unavailable',
        `Release source is unavailable (HTTP ${response.status}). Last known verified catalog is preserved.`,
        502,
      )
    }
    const contentLength = response.headers.get('content-length')
    if (contentLength && Number(contentLength) > MAX_CATALOG_BYTES) {
      throw new SoftwareUpdateError(
        'catalog_too_large',
        'Release catalog exceeds the 1 MiB size limit',
        422,
      )
    }
    if (!response.body) {
      throw new SoftwareUpdateError(
        'source_unavailable',
        'Release source returned an empty response',
        502,
      )
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > MAX_CATALOG_BYTES) {
        await reader.cancel()
        throw new SoftwareUpdateError(
          'catalog_too_large',
          'Release catalog exceeds the 1 MiB size limit',
          422,
        )
      }
      chunks.push(value)
    }
    const bytes = Buffer.concat(chunks)
    let raw: unknown
    try {
      raw = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw new SoftwareUpdateError(
        'invalid_catalog',
        'Release source did not return valid JSON',
        422,
      )
    }
    const { envelope } = verifyCatalogEnvelope(raw, this.config.releaseCatalogPublicKey)
    const fetchedAt = Date.now()
    this.db
      .insert(releaseCatalogCache)
      .values({
        sourceId,
        etag: response.headers.get('etag'),
        lastModified: response.headers.get('last-modified'),
        catalogJson: JSON.stringify(raw),
        fetchedAt,
      })
      .onConflictDoUpdate({
        target: releaseCatalogCache.sourceId,
        set: {
          etag: response.headers.get('etag'),
          lastModified: response.headers.get('last-modified'),
          catalogJson: JSON.stringify(raw),
          fetchedAt,
        },
      })
      .run()
    return { envelope, fetched: true }
  }

  private async checkRemote(effective: EffectiveSettings): Promise<DiscoveryResult> {
    if (effective.activeSource === 'official' && !this.config.officialUpdateSourceUrl) {
      throw new SoftwareUpdateError(
        'official_source_unavailable',
        'No official release source is configured in this build. Install an official Rackonte release with embedded distribution metadata or configure a signed custom source.',
        422,
      )
    }
    if (!effective.sourceUrl) {
      throw new SoftwareUpdateError(
        'source_url_missing',
        'No release source URL is configured',
        422,
      )
    }
    const url = this.validateRemoteUrl(effective.sourceUrl)
    const sourceId = sourceIdFor(effective)
    const { envelope, fetched } = await this.fetchCatalog(url, sourceId)
    const verifiedAt = Date.now()
    this.replaceEntries(sourceId, envelope.payload.releases, verifiedAt)
    for (const entry of envelope.payload.releases) {
      this.cache.registerCatalogEntry({ sourceId, entry, baseUrl: url.toString() })
    }
    return {
      sourceId,
      sourceName: effective.sourceName,
      fetched,
      conditional: !fetched,
      releases: envelope.payload.releases.length,
    }
  }

  ensureDemoData(): ReleaseCatalogEntry[] {
    const existing = this.db
      .select()
      .from(releaseCatalogEntries)
      .where(eq(releaseCatalogEntries.sourceId, 'demo'))
      .all()
    if (existing.length > 0) {
      return existing.map((row) => JSON.parse(row.catalogJson) as ReleaseCatalogEntry)
    }
    const now = Date.now()
    const demoDir = join(this.config.artifactCacheDir, 'demo', 'agent', '0.7.0', 'linux-amd64')
    mkdirSync(demoDir, { recursive: true, mode: 0o750 })
    const syntheticAgent = Buffer.from(
      'Synthetic demonstration agent artifact; not an executable binary.\n',
    )
    const agentPath = join(demoDir, 'monitoring-agent-linux-amd64')
    writeFileSync(agentPath, syntheticAgent, { mode: 0o640 })
    const agentChecksum = createHash('sha256').update(syntheticAgent).digest('hex')
    const failedServerContent = Buffer.from('Simulated failed server download placeholder')
    const failedServerChecksum = createHash('sha256').update(failedServerContent).digest('hex')
    const syntheticNote =
      'Demonstration synthetic release notes. This is not a real downloadable release. No external network request is performed.'

    const agentEntry: ReleaseCatalogEntry = {
      component: 'agent',
      version: '0.7.0',
      channel: 'stable',
      releaseId: 'agent-0.7.0-demo',
      publishedAt: now - 3 * 86_400_000,
      sourceRevision: 'demo-synthetic',
      notes: syntheticNote,
      platforms: ['linux'],
      architectures: ['amd64', 'arm64'],
      artifacts: [
        {
          id: 'monitoring-agent-linux-amd64-demo',
          name: 'monitoring-agent-linux-amd64',
          platform: 'linux',
          architecture: 'amd64',
          checksum: agentChecksum,
          sizeBytes: syntheticAgent.byteLength,
          artifactFile: 'monitoring-agent-linux-amd64',
        },
        {
          id: 'monitoring-agent-linux-arm64-demo',
          name: 'monitoring-agent-linux-arm64',
          platform: 'linux',
          architecture: 'arm64',
          checksum: createHash('sha256').update('demo arm64').digest('hex'),
          sizeBytes: 7_000_000,
          artifactFile: 'monitoring-agent-linux-arm64',
        },
      ],
      minimumServerVersion: '0.1.0',
      protocolRange: { minimum: 1, maximum: 1 },
      databaseMigration: null,
      upgradeNotes: syntheticNote,
      rollbackNotes: 'Demonstration rollback target remains available.',
    }
    const serverEntry: ReleaseCatalogEntry = {
      component: 'server',
      version: '0.2.2',
      channel: 'stable',
      releaseId: 'server-0.2.2-demo',
      publishedAt: now - 2 * 86_400_000,
      sourceRevision: 'demo-synthetic',
      notes: syntheticNote,
      platforms: ['linux'],
      architectures: ['amd64', 'arm64'],
      artifacts: [
        {
          id: 'monitoring-server-linux-amd64-demo',
          name: 'monitoring-server-linux-amd64.tar.gz',
          platform: 'linux',
          architecture: 'amd64',
          checksum: failedServerChecksum,
          sizeBytes: failedServerContent.byteLength,
          artifactFile: 'monitoring-server-linux-amd64.tar.gz',
        },
        {
          id: 'monitoring-server-linux-arm64-demo',
          name: 'monitoring-server-linux-arm64.tar.gz',
          platform: 'linux',
          architecture: 'arm64',
          checksum: createHash('sha256').update('demo server arm64').digest('hex'),
          sizeBytes: 7_000_000,
          artifactFile: 'monitoring-server-linux-arm64.tar.gz',
        },
      ],
      minimumServerVersion: '0.2.2',
      protocolRange: null,
      databaseMigration: '0011_software_updates',
      upgradeNotes: 'Demonstration upgrade guidance only.',
      rollbackNotes:
        'Demonstration rollback guidance only; restore the pre-upgrade backup if a migration ran.',
    }
    const entries = [agentEntry, serverEntry]
    this.replaceEntries('demo', entries, now)
    this.cache.registerCatalogEntry({ sourceId: 'demo', entry: agentEntry, baseUrl: null })
    this.cache.registerCatalogEntry({ sourceId: 'demo', entry: serverEntry, baseUrl: null })
    const demoRows = this.db
      .select()
      .from(artifactDownloads)
      .where(eq(artifactDownloads.sourceId, 'demo'))
      .all()
    for (const row of demoRows) {
      if (
        row.component === 'agent' &&
        row.architecture === 'amd64' &&
        row.checksum === agentChecksum
      ) {
        this.db
          .update(artifactDownloads)
          .set({
            status: 'ready',
            cachePath: agentPath,
            bytesDownloaded: syntheticAgent.byteLength,
            completedAt: now,
            updatedAt: now,
            error: null,
          })
          .where(eq(artifactDownloads.id, row.id))
          .run()
      } else if (row.component === 'server') {
        this.db
          .update(artifactDownloads)
          .set({
            status: 'failed',
            error: 'Simulated verification failure in demonstration mode',
            cachePath: null,
            bytesDownloaded: 0,
            updatedAt: now,
          })
          .where(eq(artifactDownloads.id, row.id))
          .run()
      }
    }
    return entries
  }
}
