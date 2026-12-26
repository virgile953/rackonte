import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  agentBuildVersionPath,
  channelForVersion,
  loadVersionManifest,
  type ReleaseChannelName,
  ROOT,
  readAgentBuildVersion,
  resolveGit,
  validateVersionInput,
  workingTreeClean,
} from './release.ts'
import {
  generateReleaseNotesDraft,
  releaseNotesPath,
  validateReleaseNotes,
} from './release-notes.ts'

export interface PrepareReleaseOptions {
  component: 'server' | 'agent'
  bumpOrVersion: string
  root?: string
  dryRun?: boolean
  allowDirty?: boolean
  now?: number
}

interface SemVer {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

export function parseSemVer(value: string): SemVer {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value)
  if (!match) throw new Error(`Invalid semantic version: ${value}`)
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

export function compareSemVer(a: string, b: string): number {
  const left = parseSemVer(a)
  const right = parseSemVer(b)
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  if (!left.prerelease.length && !right.prerelease.length) return 0
  if (!left.prerelease.length) return 1
  if (!right.prerelease.length) return -1
  const max = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < max; index += 1) {
    const l = left.prerelease[index]
    const r = right.prerelease[index]
    if (l === undefined) return -1
    if (r === undefined) return 1
    if (l === r) continue
    const ln = /^\d+$/.test(l)
    const rn = /^\d+$/.test(r)
    if (ln && rn) return Number(l) < Number(r) ? -1 : 1
    if (ln !== rn) return ln ? -1 : 1
    return l < r ? -1 : 1
  }
  return 0
}

export function nextVersion(current: string, bumpOrVersion: string): string {
  const currentParsed = parseSemVer(current)
  if (bumpOrVersion === 'patch' || bumpOrVersion === 'minor' || bumpOrVersion === 'major') {
    const base = bumpOrVersion === 'major' ? 0 : currentParsed.minor
    if (bumpOrVersion === 'major') return `${currentParsed.major + 1}.0.0`
    if (bumpOrVersion === 'minor') return `${currentParsed.major}.${base + 1}.0`
    return `${currentParsed.major}.${currentParsed.minor}.${currentParsed.patch + 1}`
  }
  if (bumpOrVersion === 'prerelease') {
    if (currentParsed.prerelease.length) {
      const last = currentParsed.prerelease.at(-1)!
      if (/^\d+$/.test(last)) {
        const next = [...currentParsed.prerelease.slice(0, -1), String(Number(last) + 1)]
        return `${currentParsed.major}.${currentParsed.minor}.${currentParsed.patch}-${next.join('.')}`
      }
    }
    return `${currentParsed.major}.${currentParsed.minor}.${currentParsed.patch + 1}-beta.1`
  }
  if (bumpOrVersion.startsWith('v')) throw new Error('Version must not include a leading v prefix')
  parseSemVer(bumpOrVersion)
  return bumpOrVersion
}

const MIGRATION_JOURNAL_FUTURE_TOLERANCE_MS = 5 * 60 * 1000

function migrationJournalPath(root: string): string {
  return join(root, 'packages/database/migrations/meta/_journal.json')
}

function latestMigrationTag(root: string): string | null {
  const journalPath = migrationJournalPath(root)
  if (!existsSync(journalPath)) return null
  try {
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
      entries?: Array<{ tag?: unknown }>
    }
    const tag = journal.entries?.at(-1)?.tag
    return typeof tag === 'string' && tag.trim() ? tag : null
  } catch {
    return null
  }
}

export function validateMigrationJournal(
  root = ROOT,
  now = Date.now(),
  futureToleranceMs = MIGRATION_JOURNAL_FUTURE_TOLERANCE_MS,
): string[] {
  const errors: string[] = []
  const journalPath = migrationJournalPath(root)
  if (!existsSync(journalPath)) {
    return [`Migration journal is missing: ${journalPath}`]
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(journalPath, 'utf8'))
  } catch (error) {
    return [
      `Migration journal is not valid JSON (${journalPath}): ${error instanceof Error ? error.message : String(error)}`,
    ]
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return [`Migration journal must be a JSON object: ${journalPath}`]
  }
  const entries = (parsed as { entries?: unknown }).entries
  if (!Array.isArray(entries) || entries.length === 0) {
    return ['Migration journal must contain a non-empty entries array']
  }
  let previousWhen: number | null = null
  let previousLabel = 'previous entry'
  for (let index = 0; index < entries.length; index += 1) {
    const raw = entries[index]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`Migration journal entry ${index} is not an object`)
      continue
    }
    const entry = raw as Record<string, unknown>
    const tag = entry.tag
    const label = typeof tag === 'string' && tag.trim() ? tag : `entry ${index}`
    if (typeof tag !== 'string' || !tag.trim()) {
      errors.push(`Migration journal entry ${index} has a missing or invalid tag`)
    }
    if (entry.idx !== index) {
      errors.push(
        `Migration journal entry ${label} has idx ${String(entry.idx)}; expected contiguous index ${index}`,
      )
    }
    const when = entry.when
    if (typeof when !== 'number' || !Number.isSafeInteger(when) || when <= 0) {
      errors.push(
        `Migration journal entry ${label} has an invalid timestamp ${String(when)} (expected a positive safe integer)`,
      )
      continue
    }
    if (when > now + futureToleranceMs) {
      errors.push(
        `Migration journal entry ${label} timestamp ${new Date(when).toISOString()} is in the future (now ${new Date(now).toISOString()}, tolerance ${Math.round(futureToleranceMs / 1000)}s)`,
      )
    }
    if (previousWhen !== null && when <= previousWhen) {
      errors.push(
        `Migration journal timestamps must be strictly increasing: ${label} (${when}) is not greater than ${previousLabel} (${previousWhen})`,
      )
    }
    previousWhen = when
    previousLabel = label
  }
  return errors
}

export function validateVersionManifestConsistency(
  root = ROOT,
  options: { now?: number; checkJournal?: boolean } = {},
): string[] {
  const errors: string[] = []
  const manifest = loadVersionManifest(root)
  const latest = latestMigrationTag(root)
  if (latest && manifest.databaseMigration !== latest) {
    errors.push(
      `version.json databaseMigration (${manifest.databaseMigration}) does not match latest migration journal tag (${latest})`,
    )
  }
  const versionGoPath = agentBuildVersionPath(root)
  const agentGoVersion = readAgentBuildVersion(root)
  if (agentGoVersion === null) {
    errors.push(
      `Agent build version file is missing or has no var Version declaration: ${versionGoPath}`,
    )
  } else if (agentGoVersion !== manifest.agent) {
    errors.push(
      `version.json agent (${manifest.agent}) does not match ${versionGoPath} (${agentGoVersion})`,
    )
  }
  if (!['v1'].includes(manifest.api))
    errors.push(`Unsupported API version in version.json: ${manifest.api}`)
  if (manifest.agentProtocol < 1) errors.push('agentProtocol must be >= 1')
  if (manifest.releaseCatalogSchema !== 1) {
    errors.push(`Unsupported releaseCatalogSchema: ${manifest.releaseCatalogSchema}`)
  }
  if (options.checkJournal !== false) {
    errors.push(...validateMigrationJournal(root, options.now ?? Date.now()))
  }
  return errors
}

async function writeFileAtomic(path: string, content: string): Promise<void> {
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  try {
    await writeFile(tempPath, content)
    await rename(tempPath, path)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

export async function prepareRelease(options: PrepareReleaseOptions): Promise<{
  component: 'server' | 'agent'
  currentVersion: string
  version: string
  channel: ReleaseChannelName
  tag: string
  notesPath: string
  notes: string
  wroteVersion: boolean
  wroteGoVersion: boolean
  wroteNotes: boolean
  errors: string[]
}> {
  const root = options.root ?? ROOT
  const manifestPath = join(root, 'version.json')
  const versionGoPath = agentBuildVersionPath(root)
  const manifest = loadVersionManifest(root)
  const currentVersion = manifest[options.component]
  const errors: string[] = []
  let version: string
  try {
    version = nextVersion(currentVersion, options.bumpOrVersion)
    validateVersionInput(version, options.component)
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
  if (compareSemVer(version, currentVersion) <= 0) {
    errors.push(
      `New ${options.component} version ${version} must be greater than current version ${currentVersion}`,
    )
  }
  let channel: ReleaseChannelName
  try {
    channel = channelForVersion(version, version.includes('-') ? 'beta' : 'stable')
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
  const tag = `${options.component}-v${version}`
  const existingTags = (resolveGit(root, ['tag', '--list', tag]) ?? '').trim()
  if (existingTags) errors.push(`Git tag already exists locally: ${tag}`)
  const remoteTags = (resolveGit(root, ['ls-remote', '--tags', 'origin', tag]) ?? '').trim()
  if (remoteTags) errors.push(`Git tag already exists on origin: ${tag}`)
  if (!workingTreeClean(root) && !options.allowDirty) {
    errors.push(
      'Working tree is dirty. Commit or stash unrelated changes first (or pass --allow-dirty for a local dry-run draft).',
    )
  }
  const unexpectedPending = (resolveGit(root, ['status', '--porcelain']) ?? '')
    .split('\n')
    .filter((line) => line && /(^|\/)(version\.json|release-notes\/)/.test(line))
  if (unexpectedPending.length && !options.allowDirty) {
    errors.push(`Uncommitted release preparation changes exist: ${unexpectedPending.join(', ')}`)
  }
  errors.push(...validateVersionManifestConsistency(root, { now: options.now }))
  let nextGoVersionSource: string | null = null
  if (options.component === 'agent') {
    if (!existsSync(versionGoPath)) {
      errors.push(`Agent build version file is missing: ${versionGoPath}`)
    } else {
      const source = readFileSync(versionGoPath, 'utf8')
      if (!/^var Version = "[^"]+"/m.test(source)) {
        errors.push(`Could not find var Version = "..." in ${versionGoPath}`)
      } else {
        nextGoVersionSource = source.replace(
          /^var Version = "[^"]+"/m,
          `var Version = "${version}"`,
        )
      }
    }
  }
  const notesPath = releaseNotesPath(options.component, version, root)
  const notes = existsSync(notesPath)
    ? readFileSync(notesPath, 'utf8')
    : generateReleaseNotesDraft({ component: options.component, version, root })
  if (existsSync(notesPath)) {
    const validation = validateReleaseNotes(options.component, version, notes)
    if (!validation.valid) {
      errors.push(...validation.errors.map((error) => `${notesPath}: ${error}`))
    }
  }
  const otherComponent = options.component === 'server' ? 'agent' : 'server'
  const nextManifest = {
    ...manifest,
    [options.component]: version,
  }
  if (nextManifest[otherComponent] !== manifest[otherComponent]) {
    errors.push(`Refusing to modify unrelated ${otherComponent} version`)
  }
  if (errors.length) {
    throw new Error(
      `Release preparation failed for ${options.component} ${version}:\n${errors.map((line) => `  - ${line}`).join('\n')}`,
    )
  }
  const wrote = { version: false, goVersion: false, notes: false }
  if (!options.dryRun) {
    await writeFileAtomic(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`)
    wrote.version = true
    if (options.component === 'agent') {
      if (nextGoVersionSource === null) {
        throw new Error(`Unable to update agent build version file: ${versionGoPath}`)
      }
      await writeFileAtomic(versionGoPath, nextGoVersionSource)
      wrote.goVersion = true
    }
    if (!existsSync(notesPath)) {
      await mkdir(dirname(notesPath), { recursive: true })
      await writeFile(notesPath, notes)
      wrote.notes = true
    }
  }
  return {
    component: options.component,
    currentVersion,
    version,
    channel,
    tag,
    notesPath,
    notes,
    wroteVersion: wrote.version,
    wroteGoVersion: wrote.goVersion,
    wroteNotes: wrote.notes,
    errors,
  }
}
