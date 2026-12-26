import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './release.ts'

interface SpdxPackage {
  name: string
  versionInfo?: string
  SPDXID: string
  downloadLocation: string
  filesAnalyzed: false
  supplier?: string
  externalRefs?: Array<{
    referenceCategory: string
    referenceType: string
    referenceLocator: string
  }>
}

function spdxId(kind: string, index: number): string {
  return `SPDXRef-${kind}-${index}`
}

export interface SbomTarget {
  platform: string
  architecture: string
}

function targetLabels(targets?: SbomTarget[]): string[] {
  if (!targets?.length) return []
  return [...new Set(targets.map((target) => `${target.platform}/${target.architecture}`))].sort()
}

function namespaceFor(
  component: string,
  version: string,
  commit: string,
  targets?: SbomTarget[],
): string {
  const labels = targetLabels(targets)
  const targetSuffix = labels.length ? `:${labels.join(',')}` : ''
  const digest = createHash('sha256')
    .update(`${component}@${version}:${commit}${targetSuffix}`)
    .digest('hex')
  return `https://spdx.org/spdxdocs/monitoring-${component}-${version}-${digest.slice(0, 16)}`
}

export function createSpdxDocument(input: {
  component: 'server' | 'agent'
  version: string
  commit: string
  created: string
  packages: Array<{ name: string; version?: string; ecosystem?: 'npm' | 'golang' }>
  /** Optional platform/architecture matrix covered by this release SBOM. */
  targets?: SbomTarget[]
}): Record<string, unknown> {
  const packages: SpdxPackage[] = [
    {
      name: `monitoring-${input.component}`,
      versionInfo: input.version,
      SPDXID: 'SPDXRef-Package-monitoring',
      downloadLocation: 'NOASSERTION',
      filesAnalyzed: false,
    },
  ]
  const seen = new Set<string>()
  for (const pkg of input.packages) {
    const key = `${pkg.name}@${pkg.version ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    const index = packages.length
    const entry: SpdxPackage = {
      name: pkg.name,
      versionInfo: pkg.version,
      SPDXID: spdxId(pkg.ecosystem ?? 'dep', index),
      downloadLocation: 'NOASSERTION',
      filesAnalyzed: false,
    }
    if (pkg.ecosystem === 'npm') {
      entry.externalRefs = [
        {
          referenceCategory: 'PACKAGE-MANAGER',
          referenceType: 'purl',
          referenceLocator: `pkg:npm/${pkg.name}@${pkg.version ?? ''}`,
        },
      ]
    } else if (pkg.ecosystem === 'golang') {
      entry.externalRefs = [
        {
          referenceCategory: 'PACKAGE-MANAGER',
          referenceType: 'purl',
          referenceLocator: `pkg:golang/${pkg.name}@${pkg.version ?? ''}`,
        },
      ]
    }
    packages.push(entry)
  }
  const labels = targetLabels(input.targets)
  return {
    spdxVersion: 'SPDX-2.3',
    dataLicense: 'CC0-1.0',
    SPDXID: 'SPDXRef-DOCUMENT',
    name: `monitoring-${input.component}-${input.version}`,
    documentNamespace: namespaceFor(input.component, input.version, input.commit, input.targets),
    ...(labels.length ? { comment: `Release targets: ${labels.join(', ')}` } : {}),
    creationInfo: {
      created: input.created,
      creators: ['Tool: monitoring-release-scripts'],
    },
    packages,
    relationships: packages.slice(1).map((pkg) => ({
      spdxElementId: 'SPDXRef-Package-monitoring',
      relationshipType: 'DEPENDS_ON',
      relatedSpdxElement: pkg.SPDXID,
    })),
  }
}

function parseBunPackageDir(entry: string): { name: string; version: string } | null {
  // .bun directory names are `<name>@<version>` or `@scope+name@<version>`.
  const at = entry.lastIndexOf('@')
  if (at <= 0) return null
  const rawName = entry.slice(0, at)
  const version = entry.slice(at + 1).split('+')[0]
  if (!version) return null
  const name = rawName.startsWith('@') ? rawName.replace('+', '/') : rawName
  if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) return null
  return { name, version }
}

export function serverDependencyPackages(root = ROOT): Array<{
  name: string
  version?: string
  ecosystem: 'npm'
}> {
  const bunStore = join(root, 'node_modules/.bun')
  if (!existsSync(bunStore)) {
    throw new Error(
      'node_modules/.bun is missing; run `bun install --frozen-lockfile` before generating the server SBOM',
    )
  }
  const packages: Array<{ name: string; version?: string; ecosystem: 'npm' }> = []
  for (const entry of readdirSync(bunStore).sort()) {
    if (entry.startsWith('.')) continue
    const parsed = parseBunPackageDir(entry)
    if (parsed) packages.push({ ...parsed, ecosystem: 'npm' })
  }
  for (const workspace of [
    'apps/server/package.json',
    'apps/web/package.json',
    'packages/shared/package.json',
  ]) {
    const path = join(root, workspace)
    if (!existsSync(path)) continue
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
      name?: string
      version?: string
    }
    if (manifest.name && manifest.version) {
      packages.push({ name: manifest.name, version: manifest.version, ecosystem: 'npm' })
    }
  }
  return packages
}

/**
 * Reads Go module metadata from an agent binary. Works for both ELF (Linux) and
 * PE/.exe (Windows) Go binaries because `go version -m` parses the embedded Go
 * build info regardless of the host OS or target executable format.
 */
export function agentDependencyPackages(binaryPath: string): Array<{
  name: string
  version?: string
  ecosystem: 'golang'
}> {
  if (!existsSync(binaryPath)) {
    throw new Error(`Agent binary is missing for SBOM generation: ${binaryPath}`)
  }
  const result = Bun.spawnSync(['go', 'version', '-m', binaryPath], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) {
    throw new Error(`go version -m failed for ${binaryPath}: ${result.stderr.toString()}`)
  }
  const packages: Array<{ name: string; version?: string; ecosystem: 'golang' }> = []
  for (const line of result.stdout.toString().split('\n')) {
    const match = line.trim().match(/^(dep|=>)\s+(\S+)\s+(\S+)/)
    if (!match) continue
    packages.push({ name: match[2]!, version: match[3], ecosystem: 'golang' })
  }
  return packages
}
