#!/usr/bin/env bun
import { createHash, sign } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

interface ReleaseEntry {
  version: string
  platform?: 'linux' | 'windows'
  arch: 'amd64' | 'arm64'
  checksum: string
  sizeBytes: number
  protocolVersion: number
  buildTimestamp: number
  notes: string
  channel: 'stable' | 'legacy'
  artifactFile: string
}

interface ReleaseManifest {
  version?: string
  releases: ReleaseEntry[]
  signature?: string
  signingKey?: string
}

const root = join(import.meta.dir, '..')
const agentDir = join(root, 'apps/agent')
const artifactsDir = join(root, 'artifacts/agent')
const manifestPath = join(artifactsDir, 'manifest.json')

/**
 * The legacy TypeScript agent has been retired. The flag is still recognised so
 * existing automation fails with a migration pointer instead of silently
 * building something else.
 */
function rejectLegacyRuntime(): void {
  const explicit = process.argv.find((argument) => argument.startsWith('--runtime='))
  const runtime = explicit?.slice('--runtime='.length)
  if (process.argv.includes('--legacy-bun') || (runtime && runtime !== 'go')) {
    throw new Error(
      'The legacy TypeScript agent is no longer supported. Run `bun run agent:build` to build the Go agent.',
    )
  }
}

async function readManifest(): Promise<ReleaseManifest | null> {
  if (!existsSync(manifestPath)) return null
  try {
    const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as ReleaseManifest
    return Array.isArray(parsed.releases) ? parsed : null
  } catch (error) {
    throw new Error(`Existing manifest is not valid JSON: ${String(error)}`)
  }
}

async function agentVersion(): Promise<string> {
  const source = await readFile(join(agentDir, 'internal/buildinfo/version.go'), 'utf8')
  const match = source.match(/^var Version = "([^"]+)"/m)
  if (!match?.[1]) throw new Error('Could not read the Go agent version')
  return match[1]
}

async function buildReleases(version: string): Promise<ReleaseEntry[]> {
  const outDir = join(agentDir, 'dist')
  await rm(outDir, { recursive: true, force: true })
  console.log(`building Go agent ${version} (linux amd64 + arm64, windows amd64)`)
  const build = Bun.spawnSync(['./scripts/build.sh', 'all'], {
    cwd: agentDir,
    env: { ...Bun.env, VERSION: version, OUT_DIR: outDir },
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if (build.exitCode !== 0) throw new Error('Go agent build failed')

  const targets = [
    {
      platform: 'linux' as const,
      arch: 'amd64' as const,
      source: `monitoring-agent-go-${version}-linux-amd64`,
      artifactFile: `monitoring-agent-${version}-linux-amd64`,
    },
    {
      platform: 'linux' as const,
      arch: 'arm64' as const,
      source: `monitoring-agent-go-${version}-linux-arm64`,
      artifactFile: `monitoring-agent-${version}-linux-arm64`,
    },
    {
      platform: 'windows' as const,
      arch: 'amd64' as const,
      source: `monitoring-agent-go-${version}-windows-amd64.exe`,
      artifactFile: `monitoring-agent-${version}-windows-amd64.exe`,
    },
  ]
  const releases: ReleaseEntry[] = []
  for (const target of targets) {
    const source = join(outDir, target.source)
    const destination = join(artifactsDir, target.artifactFile)
    await rm(destination, { force: true })
    await copyFile(source, destination)
    const data = await readFile(destination)
    releases.push({
      version,
      platform: target.platform,
      arch: target.arch,
      checksum: createHash('sha256').update(data).digest('hex'),
      sizeBytes: (await stat(destination)).size,
      protocolVersion: 1,
      buildTimestamp: Date.now(),
      notes: `Go agent ${version} for ${target.platform} ${target.arch}`,
      channel: 'stable',
      artifactFile: target.artifactFile,
    })
  }
  return releases
}

rejectLegacyRuntime()
const existing = await readManifest()
const version = await agentVersion()
await mkdir(artifactsDir, { recursive: true })

const built = await buildReleases(version)
// Historical releases (including legacy Bun artifacts) stay in the manifest so
// existing installations can still identify and verify what they run.
const releases = existing ? [...existing.releases] : []
for (const release of built) {
  const platform = release.platform ?? 'linux'
  const index = releases.findIndex(
    (entry) =>
      entry.version === release.version &&
      (entry.platform ?? 'linux') === platform &&
      entry.arch === release.arch,
  )
  if (index >= 0) releases[index] = release
  else releases.push(release)
}

const manifest: ReleaseManifest = { version, releases }
const privateKeyPath = Bun.env.AGENT_SIGNING_PRIVATE_KEY
if (privateKeyPath && existsSync(privateKeyPath)) {
  const privateKey = await readFile(privateKeyPath, 'utf8')
  const payload = Buffer.from(JSON.stringify(releases))
  manifest.signature = sign(null, payload, privateKey).toString('base64')
  manifest.signingKey = 'AGENT_SIGNING_PRIVATE_KEY'
  console.log('manifest signed')
} else if (Bun.env.NODE_ENV === 'production') {
  throw new Error('AGENT_SIGNING_PRIVATE_KEY must point to an Ed25519 private key in production')
} else {
  console.warn('AGENT_SIGNING_PRIVATE_KEY not set: manifest is unsigned (development only)')
}

await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`wrote ${manifestPath}`)
for (const release of built)
  console.log(
    `${release.platform ?? 'linux'}/${release.arch} ${release.version} ${release.channel} ${release.checksum} ${release.sizeBytes} bytes`,
  )
