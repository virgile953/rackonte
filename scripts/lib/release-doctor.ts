import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { OFFICIAL_DISTRIBUTION } from '../../packages/shared/src/distribution.ts'
import {
  AGENT_RELEASE_TARGETS,
  formatReleaseTarget,
  goVersionSatisfies,
  loadVersionManifest,
  ROOT,
  resolveGit,
  SERVER_RELEASE_TARGETS,
} from './release.ts'
import { listMissingReleaseNotes, releaseNotesPath, validateReleaseNotes } from './release-notes.ts'
import { validateMigrationJournal, validateVersionManifestConsistency } from './release-prepare.ts'

export interface DoctorCheck {
  name: string
  status: 'ok' | 'warn' | 'fail'
  detail: string
}

function commandAvailable(command: string): boolean {
  const args = command === 'go' ? ['version'] : ['--version']
  const result = Bun.spawnSync([command, ...args], { stdout: 'pipe', stderr: 'pipe' })
  return result.exitCode === 0
}

function envPresent(name: string): boolean {
  return Boolean(Bun.env[name]?.trim())
}

export function runReleaseDoctor(root = ROOT): DoctorCheck[] {
  const checks: DoctorCheck[] = []
  const add = (name: string, status: DoctorCheck['status'], detail: string) =>
    checks.push({ name, status, detail })
  const manifestErrors = validateVersionManifestConsistency(root, { checkJournal: false })
  add(
    'version-manifest',
    manifestErrors.length ? 'fail' : 'ok',
    manifestErrors.length
      ? manifestErrors.join('; ')
      : 'version.json, migrations and agent version.go are consistent',
  )
  const journalErrors = validateMigrationJournal(root)
  add(
    'migration-journal',
    journalErrors.length ? 'fail' : 'ok',
    journalErrors.length
      ? journalErrors.join('; ')
      : 'Migration journal entries parse with strictly increasing, non-future timestamps',
  )
  const manifest = loadVersionManifest(root)
  add(
    'versions',
    'ok',
    `server=${manifest.server} agent=${manifest.agent} api=${manifest.api} protocol=${manifest.agentProtocol} migration=${manifest.databaseMigration}`,
  )
  add(
    'release-targets',
    'ok',
    `agent=${AGENT_RELEASE_TARGETS.map(formatReleaseTarget).join(', ')}; server=${SERVER_RELEASE_TARGETS.map(formatReleaseTarget).join(', ')}`,
  )
  add(
    'windows-trust-model',
    'ok',
    'Windows agent .exe artifacts are authenticated by Rackonte Ed25519 signed catalog + legacy manifest and SHA-256 checksums (verified as PE32+ AMD64); no Microsoft Authenticode signature or certificate is claimed or required',
  )
  const remote = resolveGit(root, ['remote', 'get-url', 'origin'])
  add(
    'repository',
    remote ? 'ok' : 'warn',
    remote
      ? `origin configured (${remote.replace(/\/\/[^/@]+@/, '//***@')}); official distribution ${OFFICIAL_DISTRIBUTION.owner}/${OFFICIAL_DISTRIBUTION.repository}`
      : 'No origin remote configured',
  )
  const head = resolveGit(root, ['rev-parse', 'HEAD'])
  add('git-commit', head ? 'ok' : 'fail', head ?? 'No git commit available')
  const status = resolveGit(root, ['status', '--porcelain']) ?? ''
  add(
    'working-tree',
    status ? 'warn' : 'ok',
    status ? 'Working tree has uncommitted changes' : 'Clean',
  )
  add('tool-bun', commandAvailable('bun') ? 'ok' : 'fail', `bun ${Bun.version}`)
  if (commandAvailable('go')) {
    const detected = Bun.spawnSync(['go', 'version'], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
      .stdout.toString()
      .trim()
    if (goVersionSatisfies(detected, 1, 27)) {
      add('tool-go', 'ok', `${detected || 'go available'} (agent builds require Go >= 1.27)`)
    } else {
      add(
        'tool-go',
        'fail',
        `${detected || 'unknown Go version'} is older than required Go >= 1.27 for agent builds`,
      )
    }
  } else {
    add('tool-go', 'warn', 'Go is required for agent builds')
  }
  add(
    'tool-gh',
    commandAvailable('gh') ? 'ok' : 'warn',
    commandAvailable('gh') ? 'gh CLI available' : 'gh CLI not found',
  )
  add(
    'tool-docker',
    commandAvailable('docker') ? 'ok' : 'warn',
    commandAvailable('docker')
      ? 'docker available'
      : 'Docker only required for local container builds',
  )
  const ghAuth = commandAvailable('gh')
    ? Bun.spawnSync(['gh', 'auth', 'status'], { stdout: 'pipe', stderr: 'pipe' })
    : null
  add(
    'github-auth',
    ghAuth?.exitCode === 0 ? 'ok' : 'warn',
    ghAuth?.exitCode === 0
      ? 'gh is authenticated (token not displayed)'
      : 'gh is not authenticated; GitHub automation cannot be inspected',
  )
  const signingEnv = [
    'RELEASE_SIGNING_PRIVATE_KEY',
    'RELEASE_CATALOG_PRIVATE_KEY',
    'AGENT_SIGNING_PRIVATE_KEY',
  ]
  const presentSigning = signingEnv.filter(envPresent)
  add(
    'signing-private-key',
    presentSigning.length ? 'ok' : 'warn',
    presentSigning.length
      ? `Configured via ${presentSigning.join(', ')} (value not displayed)`
      : 'No production signing key configured; official publication will fail closed',
  )
  const publicEnv = [
    'RELEASE_CATALOG_PUBLIC_KEY',
    'AGENT_SIGNING_PUBLIC_KEY',
    'RELEASE_SIGNING_PUBLIC_KEY',
  ]
  const presentPublic = publicEnv.filter(envPresent)
  const keysFile = join(root, 'config/official-release-keys.json')
  let embeddedKeys = 0
  if (existsSync(keysFile)) {
    try {
      const parsed = JSON.parse(readFileSync(keysFile, 'utf8')) as { keys?: unknown[] }
      embeddedKeys = Array.isArray(parsed.keys) ? parsed.keys.length : 0
    } catch {
      add('official-keys', 'fail', 'config/official-release-keys.json is not valid JSON')
    }
  }
  add(
    'official-public-keys',
    embeddedKeys > 0 ? 'ok' : 'warn',
    embeddedKeys > 0
      ? `${embeddedKeys} embedded official public key(s) configured`
      : 'No embedded official public key yet; generate an official signing identity and commit only its public key',
  )
  add(
    'trusted-public-key-env',
    presentPublic.length ? 'ok' : 'warn',
    presentPublic.length
      ? `Configured via ${presentPublic.join(', ')}`
      : 'No verification public key environment variable set',
  )
  const missingNotes = listMissingReleaseNotes(root)
  add(
    'release-notes',
    missingNotes.length ? 'warn' : 'ok',
    missingNotes.length
      ? `Missing notes for current versions: ${missingNotes.join(', ')}`
      : 'Release notes exist for current versions',
  )
  const currentNotesErrors: string[] = []
  for (const [component, version] of [
    ['server', manifest.server],
    ['agent', manifest.agent],
  ] as const) {
    const notesPath = releaseNotesPath(component, version, root)
    if (!existsSync(notesPath)) continue
    const validation = validateReleaseNotes(component, version, readFileSync(notesPath, 'utf8'))
    currentNotesErrors.push(...validation.errors.map((error) => `${component}: ${error}`))
  }
  add(
    'release-notes-content',
    currentNotesErrors.length ? 'fail' : 'ok',
    currentNotesErrors.length
      ? currentNotesErrors.join('; ')
      : 'Current release notes are complete and within the 4000-character limit',
  )
  add(
    'distribution',
    'ok',
    `catalog=${OFFICIAL_DISTRIBUTION.catalogUrl} releases=${OFFICIAL_DISTRIBUTION.releasesUrl} image=${OFFICIAL_DISTRIBUTION.containerImage}`,
  )
  add(
    'github-pages',
    'warn',
    'Verify Pages uses GitHub Actions workflow mode (`build_type=workflow`) with `gh api repos/OWNER/REPO/pages`; gh-pages is persistent catalog storage deployed by actions/deploy-pages (see docs/release-publishing.md)',
  )
  add(
    'container-registry',
    'ok',
    `GHCR target ${OFFICIAL_DISTRIBUTION.containerImage}; workflow uses built-in GITHUB_TOKEN package permissions`,
  )
  return checks
}
