import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { OFFICIAL_DISTRIBUTION } from '../../packages/shared/src/distribution.ts'
import type {
  ReleaseCatalogArtifact,
  ReleaseCatalogEntry,
  ReleaseCatalogEnvelope,
  ReleaseCatalogPayload,
} from '../../packages/shared/src/releases.ts'
import {
  AGENT_RELEASE_TARGETS,
  channelForVersion,
  copyTreeFiltered,
  deterministicTarGz,
  ensureCleanOutput,
  fixedPermissions,
  publicKeyFromPrivate,
  type ReleaseArchitecture,
  type ReleaseChannelName,
  type ReleasePlatform,
  type ReleaseTarget,
  ROOT,
  SERVER_RELEASE_TARGETS,
  SUPPORTED_ARCHITECTURES,
  sha256File,
  signingKeyIdFor,
  signPayload,
  validateLinuxElfBytes,
  validateVersionInput,
  validateWindowsPeBytes,
  walkFiles,
  writeChecksums,
  writeJson,
} from './release.ts'
import { validateCatalogConsistency } from './release-catalog.ts'
import { MAX_RELEASE_NOTES_LENGTH } from './release-notes.ts'
import { agentDependencyPackages, createSpdxDocument, serverDependencyPackages } from './sbom.ts'

export interface BuildOptions {
  root?: string
  outputRoot: string
  version: string
  channel?: ReleaseChannelName
  commit: string
  epochSeconds: number
  timestampIso: string
  signingKey: string
  ephemeralSigningKey?: boolean
  force?: boolean
  allowDirty?: boolean
  notes?: string
  notesFile?: string
  skipBuild?: boolean
}

export interface ReleaseArtifactRecord {
  name: string
  component: 'server' | 'agent'
  version: string
  platform: ReleasePlatform
  architecture: ReleaseArchitecture
  sizeBytes: number
  checksum: string
}

function sharedCatalogPlatform(platform: ReleasePlatform): ReleaseCatalogArtifact['platform'] {
  return platform
}

function officialFlag(options: BuildOptions): boolean {
  return !options.allowDirty && !options.ephemeralSigningKey
}

async function checksumEntries(directory: string): Promise<string[]> {
  return (await walkFiles(directory))
    .map((file) => relative(directory, file))
    .filter((name) => name !== 'checksums.txt')
}

export const DEVELOPMENT_BUILD_NOTES_PREFIX = 'Development build (not an official release). '

export interface EmbeddedReleaseNotesEntry {
  label: string
  value: string | null | undefined
}

/**
 * Validates the final notes strings that will be embedded in legacy agent
 * manifests and signed catalogs. The server rejects legacy manifest entries
 * whose notes exceed 4000 characters (`invalid_notes`), so release builds must
 * fail closed before writing manifest.json/catalog metadata.
 */
export function validateEmbeddedReleaseNotes(
  component: 'server' | 'agent',
  version: string,
  entries: EmbeddedReleaseNotesEntry[],
  options: { notesFilePath?: string; developmentPrefix?: boolean } = {},
): void {
  const violations = entries.filter(
    (entry): entry is EmbeddedReleaseNotesEntry & { value: string } =>
      typeof entry.value === 'string' && entry.value.length > MAX_RELEASE_NOTES_LENGTH,
  )
  if (violations.length === 0) return
  const maxOver = Math.max(
    ...violations.map((entry) => entry.value.length - MAX_RELEASE_NOTES_LENGTH),
  )
  const details = violations
    .map(
      (entry) =>
        `${entry.label}: ${entry.value.length} characters (${entry.value.length - MAX_RELEASE_NOTES_LENGTH} over limit)`,
    )
    .join('; ')
  const prefixHint = options.developmentPrefix
    ? ` The embedded string includes the ${DEVELOPMENT_BUILD_NOTES_PREFIX.length}-character development-build prefix; shorten the source notes by at least ${maxOver} characters.`
    : ` Shorten the release notes by at least ${maxOver} characters.`
  const fileHint = options.notesFilePath ? ` Source notes: ${options.notesFilePath}` : ''
  throw new Error(
    `Release notes for ${component} ${version} exceed the server limit of ${MAX_RELEASE_NOTES_LENGTH} characters and cannot be embedded: ${details}.${prefixHint}${fileHint}`,
  )
}

function signingKeyId(privateKeyPem: string): string {
  return signingKeyIdFor(publicKeyFromPrivate(privateKeyPem))
}

async function releaseNotes(
  options: BuildOptions,
  component: 'server' | 'agent',
  root = ROOT,
): Promise<string | null> {
  if (options.notes !== undefined) return options.notes
  const candidates = [
    options.notesFile,
    join(root, 'release-notes', `${component}-${options.version}.md`),
    join(root, 'release-notes', `${component}.md`),
  ]
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return readFile(candidate, 'utf8')
  }
  return null
}

function catalogArtifact(
  name: string,
  platform: ReleasePlatform,
  architecture: ReleaseArchitecture,
  checksum: string,
  sizeBytes: number,
): ReleaseCatalogArtifact {
  return {
    id: `${basename(name)}-${architecture}`,
    name,
    platform: sharedCatalogPlatform(platform),
    architecture,
    checksum,
    sizeBytes,
    artifactFile: name,
  }
}

export function catalogArtifactName(
  component: 'server' | 'agent',
  platform: ReleasePlatform,
  architecture: ReleaseArchitecture,
): string {
  if (component === 'server') {
    if (platform !== 'linux') throw new Error('Server releases only target linux')
    return `monitoring-server-linux-${architecture}.tar.gz`
  }
  if (platform === 'windows') {
    if (architecture !== 'amd64') {
      throw new Error(`Unsupported Windows agent architecture: ${architecture}`)
    }
    return `monitoring-agent-windows-${architecture}.exe`
  }
  return `monitoring-agent-linux-${architecture}`
}

function targetOutputName(component: 'server' | 'agent', target: ReleaseTarget): string {
  // Agent catalog/installed names match the historical Linux naming and use the
  // .exe suffix for Windows; server archives stay Linux-only.
  return catalogArtifactName(component, target.platform, target.architecture)
}

async function writeCatalog(
  directory: string,
  entry: ReleaseCatalogEntry,
  signingKey: string,
  timestampIso: string,
): Promise<void> {
  const payload: ReleaseCatalogPayload = {
    schemaVersion: 1,
    generatedAt: Date.parse(timestampIso),
    releases: [entry],
  }
  const envelope: ReleaseCatalogEnvelope = {
    schemaVersion: 1,
    payload,
    signature: signPayload(payload, signingKey),
    signingKeyId: signingKeyId(signingKey),
  }
  await writeJson(join(directory, 'release-catalog.json'), envelope)
}

function runBuild(command: string[], root: string, env: Record<string, string | undefined>): void {
  const result = Bun.spawnSync(command, {
    cwd: root,
    env: { ...Bun.env, ...env },
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if (result.exitCode !== 0) {
    throw new Error(`Release build step failed (${result.exitCode}): ${command.join(' ')}`)
  }
}

export async function buildAgentRelease(options: BuildOptions): Promise<{
  directory: string
  catalog: ReleaseCatalogEntry
  artifacts: ReleaseArtifactRecord[]
}> {
  const root = options.root ?? ROOT
  const channel = channelForVersion(options.version, options.channel)
  validateVersionInput(options.version, 'agent')
  const directory = join(options.outputRoot, 'agent', options.version)
  const notes = await releaseNotes(options, 'agent', root)
  const developmentPrefix = officialFlag(options) ? '' : DEVELOPMENT_BUILD_NOTES_PREFIX
  const fallbackNotes = (platform: ReleasePlatform, architecture: ReleaseArchitecture) =>
    `Go agent ${options.version} for ${platform} ${architecture}`
  const manifestNotes = (target: {
    platform: ReleasePlatform
    architecture: ReleaseArchitecture
  }) => `${developmentPrefix}${notes ?? fallbackNotes(target.platform, target.architecture)}`
  const catalogNotes = notes === null ? developmentPrefix || null : `${developmentPrefix}${notes}`
  const catalogUpgradeNotes = notes
  validateEmbeddedReleaseNotes(
    'agent',
    options.version,
    [
      ...AGENT_RELEASE_TARGETS.map((target) => ({
        label: `manifest ${target.platform}/${target.architecture} notes`,
        value: manifestNotes(target),
      })),
      { label: 'catalog notes', value: catalogNotes },
      { label: 'catalog upgradeNotes', value: catalogUpgradeNotes },
    ],
    {
      notesFilePath:
        options.notes !== undefined
          ? options.notesFile
          : join(root, 'release-notes', `agent-${options.version}.md`),
      developmentPrefix: Boolean(developmentPrefix),
    },
  )
  const agentDir = join(root, 'apps/agent')
  if (!existsSync(join(agentDir, 'go.mod'))) {
    throw new Error(
      'Go agent source is missing under apps/agent; install Go >= 1.23 and clone the repository or release source archive',
    )
  }
  const goMod = await readFile(join(agentDir, 'go.mod'), 'utf8')
  const modulePath = /^module\s+(\S+)/m.exec(goMod)?.[1]
  if (!modulePath) throw new Error('Unable to determine Go module path from apps/agent/go.mod')
  await ensureCleanOutput(directory, Boolean(options.force))
  const ldflags = [
    '-s',
    '-w',
    `-X ${modulePath}/internal/buildinfo.Version=${options.version}`,
    `-X ${modulePath}/internal/buildinfo.Commit=${options.commit}`,
    `-X ${modulePath}/internal/buildinfo.BuildTimestamp=${options.timestampIso}`,
  ].join(' ')
  const artifacts: ReleaseArtifactRecord[] = []
  const catalogArtifacts: ReleaseCatalogArtifact[] = []
  for (const target of AGENT_RELEASE_TARGETS) {
    const { platform, architecture } = target
    const outputName = targetOutputName('agent', target)
    const destination = join(directory, outputName)
    console.log(`release: building agent ${options.version} ${platform}/${architecture}`)
    runBuild(
      [
        'go',
        'build',
        '-trimpath',
        '-buildvcs=false',
        '-mod=readonly',
        '-ldflags',
        ldflags,
        '-o',
        destination,
        './cmd/monitoring-agent',
      ],
      agentDir,
      {
        CGO_ENABLED: '0',
        GOOS: platform,
        GOARCH: architecture,
        SOURCE_DATE_EPOCH: String(options.epochSeconds),
        GOTOOLCHAIN: 'local',
      },
    )
    const builtBytes = await readFile(destination)
    if (platform === 'windows') validateWindowsPeBytes(outputName, builtBytes)
    else validateLinuxElfBytes(outputName, builtBytes, architecture)
    const buildInfo = Bun.spawnSync(['go', 'version', '-m', destination], {
      cwd: agentDir,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (buildInfo.exitCode !== 0) {
      throw new Error(
        `Unable to read Go build metadata for ${outputName}: ${buildInfo.stderr.toString()}`,
      )
    }
    const buildMetadata = buildInfo.stdout.toString()
    for (const expected of [`GOOS=${platform}`, `GOARCH=${architecture}`, 'CGO_ENABLED=0']) {
      if (!buildMetadata.includes(expected)) {
        throw new Error(
          `Built ${outputName} is missing Go build metadata ${expected}; refusing to package a mis-targeted binary`,
        )
      }
    }
    chmodSync(destination, 0o755)
    const stats = statSync(destination)
    const checksum = await sha256File(destination)
    artifacts.push({
      name: outputName,
      component: 'agent',
      version: options.version,
      platform,
      architecture,
      sizeBytes: stats.size,
      checksum,
    })
    catalogArtifacts.push(catalogArtifact(outputName, platform, architecture, checksum, stats.size))
  }

  const releases = artifacts.map((artifact) => ({
    version: options.version,
    platform: artifact.platform,
    arch: artifact.architecture,
    checksum: artifact.checksum,
    sizeBytes: artifact.sizeBytes,
    protocolVersion: 1,
    buildTimestamp: Date.parse(options.timestampIso),
    notes: manifestNotes(artifact),
    channel,
    artifactFile: artifact.name,
  }))
  // Historical compatibility: the legacy manifest signature is Ed25519 over
  // the exact UTF-8 bytes of JSON.stringify(manifest.releases), including the
  // optional platform field on every entry. Artifacts themselves (including
  // the Windows .exe) are authenticated by SHA-256 checksums and the signed
  // catalog; no Microsoft Authenticode signature is claimed.
  const legacyManifest = {
    version: options.version,
    releases,
    signature: signPayload(releases, options.signingKey),
    signingKey: signingKeyId(options.signingKey),
  }
  await writeJson(join(directory, 'manifest.json'), legacyManifest)

  // Read Go build/module metadata from every target binary, including the
  // Windows PE artifact (`go version -m` parses PE build info too).
  const dependencyPackages = artifacts.flatMap((artifact) =>
    agentDependencyPackages(join(directory, artifact.name)),
  )
  const spdx = createSpdxDocument({
    component: 'agent',
    version: options.version,
    commit: options.commit,
    created: options.timestampIso,
    packages: dependencyPackages,
    targets: AGENT_RELEASE_TARGETS,
  })
  await writeJson(join(directory, 'sbom.spdx.json'), spdx)

  const catalog: ReleaseCatalogEntry = {
    component: 'agent',
    version: options.version,
    channel,
    releaseId: `agent-${options.version}-${options.commit.slice(0, 12)}`,
    publishedAt: Date.parse(options.timestampIso),
    sourceRevision: options.commit,
    notes: catalogNotes,
    platforms: [...new Set(artifacts.map((artifact) => artifact.platform))],
    architectures: [...new Set(artifacts.map((artifact) => artifact.architecture))],
    artifacts: catalogArtifacts,
    minimumServerVersion: null,
    protocolRange: { minimum: 1, maximum: 1 },
    databaseMigration: null,
    upgradeNotes: catalogUpgradeNotes,
    rollbackNotes:
      'Roll back through the existing rollout mechanism to a previously verified agent release.',
    signingKeyId: signingKeyId(options.signingKey),
  }
  await writeCatalog(directory, catalog, options.signingKey, options.timestampIso)

  await writeChecksums(directory, await checksumEntries(directory))
  return { directory, catalog, artifacts }
}

function serverPackageJson(options: BuildOptions): Record<string, unknown> {
  return {
    name: 'monitoring-server-runtime',
    version: options.version,
    private: true,
    type: 'module',
    scripts: {
      start: 'bun apps/server/dist/index.js',
      provisioner: 'bun apps/server/dist/provisioner.js',
      'backup-worker': 'bun apps/server/dist/backup-worker.js',
      updater: 'bun apps/server/dist/rackonte-updater.js',
    },
  }
}

async function stageServer(
  stageParent: string,
  architecture: ReleaseArchitecture,
  options: BuildOptions,
  root: string,
): Promise<string> {
  const stageName = `monitoring-server-${options.version}-linux-${architecture}`
  const stage = join(stageParent, stageName)
  await mkdir(stage, { recursive: true })
  await writeJson(join(stage, 'package.json'), serverPackageJson(options))
  await writeJson(join(stage, 'version.json'), {
    ...JSON.parse(await readFile(join(root, 'version.json'), 'utf8')),
    server: options.version,
  })

  const serverDist = join(root, 'apps/server/dist')
  for (const name of ['index.js', 'provisioner.js', 'backup-worker.js', 'rackonte-updater.js']) {
    const source = join(serverDist, name)
    if (!existsSync(source)) throw new Error(`Server bundle is missing: ${source}`)
    await mkdir(join(stage, 'apps/server/dist'), { recursive: true })
    await copyFile(source, join(stage, 'apps/server/dist', name))
  }
  await mkdir(join(stage, 'lib'), { recursive: true })
  await copyFile(join(serverDist, 'rackonte-updater.js'), join(stage, 'lib/rackonte-updater.js'))
  await copyTreeFiltered(
    join(root, 'apps/web/dist'),
    join(stage, 'apps/web/dist'),
    (rel) => !rel.endsWith('.map'),
  )
  await copyTreeFiltered(
    join(root, 'packages/database/migrations'),
    join(stage, 'packages/database/migrations'),
  )
  if (existsSync(join(root, 'deploy/systemd'))) {
    await copyTreeFiltered(join(root, 'deploy/systemd'), join(stage, 'deploy/systemd'))
  }
  if (existsSync(join(root, 'deploy/polkit'))) {
    await copyTreeFiltered(join(root, 'deploy/polkit'), join(stage, 'deploy/polkit'))
  }
  if (existsSync(join(root, 'deploy/scripts'))) {
    await copyTreeFiltered(join(root, 'deploy/scripts'), join(stage, 'deploy/scripts'))
  }
  const envExample = existsSync(join(root, '.env.example')) ? join(root, '.env.example') : null
  if (envExample) await copyFile(envExample, join(stage, 'env.example'))
  const keysPath = join(root, 'config/official-release-keys.json')
  let officialKeys: unknown[] = []
  if (existsSync(keysPath)) {
    try {
      const parsed = JSON.parse(await readFile(keysPath, 'utf8')) as { keys?: unknown[] }
      officialKeys = Array.isArray(parsed.keys) ? parsed.keys : []
    } catch {
      officialKeys = []
    }
  }
  await writeJson(join(stage, 'official-distribution.json'), {
    schemaVersion: 1,
    distribution: OFFICIAL_DISTRIBUTION,
    keys: officialKeys,
  })
  const notesFile = join(root, 'release-notes', `server-${options.version}.md`)
  if (existsSync(notesFile)) {
    await copyFile(notesFile, join(stage, 'RELEASE_NOTES.md'))
  }

  await mkdir(join(stage, 'bin'), { recursive: true })
  await writeFile(
    join(stage, 'bin/monitoring-server'),
    `#!/bin/sh
set -eu
if ! command -v bun >/dev/null 2>&1; then
  echo "monitoring-server requires Bun >= 1.3 on PATH (this archive is runtime-dependent, not a standalone executable)." >&2
  exit 1
fi
: "\${NODE_ENV:=production}"
export NODE_ENV
exec bun apps/server/dist/index.js "$@"
`,
  )
  chmodSync(join(stage, 'bin/monitoring-server'), 0o755)
  await writeJson(join(stage, 'RELEASE.json'), {
    schemaVersion: 1,
    component: 'server',
    version: options.version,
    channel: channelForVersion(options.version, options.channel),
    architecture,
    platform: 'linux',
    commit: options.commit,
    buildTimestamp: options.timestampIso,
    runtime: 'bun >= 1.3 (required on target host)',
    official: officialFlag(options),
    distribution: officialFlag(options) ? OFFICIAL_DISTRIBUTION.identity : 'development',
    signingKeyId: signingKeyId(options.signingKey),
    protocolVersion: 1,
    databaseMigration: JSON.parse(await readFile(join(root, 'version.json'), 'utf8'))
      .databaseMigration,
  })
  for (const file of await walkFiles(stage)) fixedPermissions(file)
  // Keep the runtime-dependent launcher executable after normalizing the rest
  // of the archive tree to deterministic non-executable file permissions.
  chmodSync(join(stage, 'bin/monitoring-server'), 0o755)
  await copyFile(join(stage, 'bin/monitoring-server'), join(stage, 'bin/rackonte'))
  chmodSync(join(stage, 'bin/rackonte'), 0o755)
  return stage
}

export async function buildServerRelease(options: BuildOptions): Promise<{
  directory: string
  catalog: ReleaseCatalogEntry
  artifacts: ReleaseArtifactRecord[]
}> {
  const root = options.root ?? ROOT
  const channel = channelForVersion(options.version, options.channel)
  validateVersionInput(options.version, 'server')
  if (!existsSync(join(root, 'apps/server/src/index.ts'))) {
    throw new Error(
      'Server source is missing. The native server archive build requires the repository build inputs (Bun, web/server sources and migrations).',
    )
  }
  const notes = await releaseNotes(options, 'server', root)
  const serverDevelopmentPrefix = officialFlag(options) ? '' : DEVELOPMENT_BUILD_NOTES_PREFIX
  const serverCatalogNotes =
    notes === null ? serverDevelopmentPrefix || null : `${serverDevelopmentPrefix}${notes}`
  const serverUpgradeNotes = `${serverDevelopmentPrefix}${notes ?? 'Back up the SQLite database, then replace the running version and restart. Migrations run at startup.'}`
  validateEmbeddedReleaseNotes(
    'server',
    options.version,
    [
      { label: 'catalog notes', value: serverCatalogNotes },
      { label: 'catalog upgradeNotes', value: serverUpgradeNotes },
    ],
    {
      notesFilePath:
        options.notes !== undefined
          ? options.notesFile
          : join(root, 'release-notes', `server-${options.version}.md`),
      developmentPrefix: Boolean(serverDevelopmentPrefix),
    },
  )
  if (!options.skipBuild) {
    console.log(`release: building server ${options.version}`)
    runBuild(['bun', 'run', 'build'], root, {
      SOURCE_DATE_EPOCH: String(options.epochSeconds),
      NODE_ENV: 'production',
    })
  }
  const directory = join(options.outputRoot, 'server', options.version)
  await ensureCleanOutput(directory, Boolean(options.force))
  const stageParent = join(directory, '.staging')
  await mkdir(stageParent, { recursive: true })
  const artifacts: ReleaseArtifactRecord[] = []
  const catalogArtifacts: ReleaseCatalogArtifact[] = []
  try {
    for (const target of SERVER_RELEASE_TARGETS) {
      const { platform, architecture } = target
      const stage = await stageServer(stageParent, architecture, options, root)
      const stageName = basename(stage)
      const archiveName = targetOutputName('server', target)
      const archivePath = join(directory, archiveName)
      await deterministicTarGz(stageParent, stageName, archivePath, options.epochSeconds)
      const stats = statSync(archivePath)
      const checksum = await sha256File(archivePath)
      artifacts.push({
        name: archiveName,
        component: 'server',
        version: options.version,
        platform,
        architecture,
        sizeBytes: stats.size,
        checksum,
      })
      catalogArtifacts.push(
        catalogArtifact(archiveName, platform, architecture, checksum, stats.size),
      )
    }
  } finally {
    // Remove staging even after a failed archive build (temporary only).
    await rm(stageParent, { recursive: true, force: true })
  }

  const composeSource = join(root, 'deploy/docker/compose.production.yaml')
  const fallbackCompose = join(root, 'deploy/docker/compose.yaml')
  const composePath = existsSync(composeSource) ? composeSource : fallbackCompose
  if (existsSync(composePath)) {
    await copyFile(composePath, join(directory, 'compose.yaml'))
  }
  if (existsSync(join(root, '.env.example'))) {
    await copyFile(join(root, '.env.example'), join(directory, 'env.example'))
  }
  await writeJson(join(directory, 'server-manifest.json'), {
    schemaVersion: 1,
    component: 'server',
    version: options.version,
    channel,
    releaseId: `server-${options.version}-${options.commit.slice(0, 12)}`,
    publishedAt: Date.parse(options.timestampIso),
    sourceRevision: options.commit,
    minimumServerVersion: options.version,
    databaseMigration:
      (await readFile(join(root, 'version.json'), 'utf8')).match(
        /"databaseMigration":\s*"([^"]+)"/,
      )?.[1] ?? null,
    official: officialFlag(options),
    artifacts,
  })

  const spdx = createSpdxDocument({
    component: 'server',
    version: options.version,
    commit: options.commit,
    created: options.timestampIso,
    packages: serverDependencyPackages(root),
  })
  await writeJson(join(directory, 'sbom.spdx.json'), spdx)

  const catalog: ReleaseCatalogEntry = {
    component: 'server',
    version: options.version,
    channel,
    releaseId: `server-${options.version}-${options.commit.slice(0, 12)}`,
    publishedAt: Date.parse(options.timestampIso),
    sourceRevision: options.commit,
    notes: serverCatalogNotes,
    platforms: ['linux'],
    architectures: [...SUPPORTED_ARCHITECTURES],
    artifacts: catalogArtifacts,
    minimumServerVersion: options.version,
    protocolRange: null,
    databaseMigration:
      JSON.parse(await readFile(join(root, 'version.json'), 'utf8')).databaseMigration ?? null,
    upgradeNotes: serverUpgradeNotes,
    rollbackNotes:
      'Application rollback requires restoring the pre-upgrade database backup when a newer schema migration has been applied.',
    signingKeyId: signingKeyId(options.signingKey),
  }
  await writeCatalog(directory, catalog, options.signingKey, options.timestampIso)

  await writeChecksums(directory, await checksumEntries(directory))
  return { directory, catalog, artifacts }
}

export async function readCatalogEnvelope(path: string): Promise<ReleaseCatalogEnvelope> {
  return JSON.parse(await readFile(path, 'utf8')) as ReleaseCatalogEnvelope
}

/**
 * Re-signs an existing single-release catalog after deliberate metadata
 * changes, refreshes its checksums and always records the key ID of the key
 * that actually signed the envelope.
 */
export async function resignReleaseCatalog(
  directory: string,
  signingKey: string,
): Promise<ReleaseCatalogEnvelope> {
  const catalogPath = join(directory, 'release-catalog.json')
  if (!existsSync(catalogPath)) {
    throw new Error(`No existing release catalog found at ${catalogPath}; run release:build first`)
  }
  const envelope = await readCatalogEnvelope(catalogPath)
  const errors = validateCatalogConsistency(envelope)
  if (errors.length) {
    throw new Error(`Refusing to re-sign an invalid release catalog:\n  - ${errors.join('\n  - ')}`)
  }
  const payload = envelope.payload
  const next: ReleaseCatalogEnvelope = {
    schemaVersion: envelope.schemaVersion,
    payload,
    signature: signPayload(payload, signingKey),
    signingKeyId: signingKeyId(signingKey),
  }
  await writeJson(catalogPath, next)
  await writeChecksums(directory, await checksumEntries(directory))
  return next
}

export function catalogMerge(
  existing: ReleaseCatalogEntry[],
  addition: ReleaseCatalogEntry,
): ReleaseCatalogEntry[] {
  const filtered = existing.filter(
    (entry) => !(entry.component === addition.component && entry.version === addition.version),
  )
  return [...filtered, addition].sort((a, b) =>
    `${a.component}:${a.version}`.localeCompare(`${b.component}:${b.version}`),
  )
}

export async function listReleaseDirectories(outputRoot: string): Promise<string[]> {
  if (!existsSync(outputRoot)) return []
  const dirs: string[] = []
  for (const component of ['server', 'agent']) {
    const componentDir = join(outputRoot, component)
    if (!existsSync(componentDir)) continue
    for (const entry of readdirSync(componentDir, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(join(componentDir, entry.name))
    }
  }
  return dirs.sort()
}
