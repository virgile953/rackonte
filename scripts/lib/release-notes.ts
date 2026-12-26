import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type ReleaseComponentName, ROOT, resolveGit } from './release.ts'

export interface ReleaseNotesValidation {
  valid: boolean
  errors: string[]
}

const DRAFT_MARKER = '<!-- RELEASE_NOTES_DRAFT: edit before publishing -->'
const TEMPLATE_MARKERS = [DRAFT_MARKER, /\{\{[^}]+\}\}/, /\bTODO\b/, /\bTBD\b/]
export const MAX_RELEASE_NOTES_LENGTH = 4000

export function releaseNotesPath(
  component: 'server' | 'agent',
  version: string,
  root = ROOT,
): string {
  return join(root, 'release-notes', `${component}-${version}.md`)
}

export function validateReleaseNotes(
  component: 'server' | 'agent',
  version: string,
  notes: string | null | undefined,
): ReleaseNotesValidation {
  const errors: string[] = []
  const text = notes?.trim() ?? ''
  if (!text) {
    errors.push(`Missing release notes for ${component} ${version} (${component}-${version}.md)`)
    return { valid: false, errors }
  }
  for (const marker of TEMPLATE_MARKERS) {
    if (typeof marker === 'string' ? text.includes(marker) : marker.test(text)) {
      errors.push('Release notes still contain unresolved draft/template markers')
      break
    }
  }
  if (text.length < 40) errors.push('Release notes are too short to describe the release')
  if (text.length > MAX_RELEASE_NOTES_LENGTH) {
    errors.push(
      `Release notes are too long (${text.length} characters; maximum ${MAX_RELEASE_NOTES_LENGTH})`,
    )
  }
  const guidance =
    component === 'server'
      ? /\b(upgrad|backup|database|install)\w*/i
      : /\b(agent|rollout|deploy|upgrad)\w*/i
  if (!guidance.test(text)) {
    errors.push(
      component === 'server'
        ? 'Server release notes must include upgrade/rollback guidance'
        : 'Agent release notes must include deployment/rollout guidance',
    )
  }
  return { valid: errors.length === 0, errors }
}

function previousTag(component: 'server' | 'agent', root: string): string | null {
  const tags = (resolveGit(root, ['tag', '--list', `${component}-v*`, '--sort=-v:refname']) ?? '')
    .split('\n')
    .filter(Boolean)
  return tags[0] ?? null
}

function gitLogSince(component: 'server' | 'agent', tag: string | null, root: string): string[] {
  const range = tag ? `${tag}..HEAD` : 'HEAD'
  const args = ['log', '--no-merges', '--format=%h|%s', range, '--']
  if (component === 'server') {
    args.push('apps', 'packages', 'deploy', 'scripts')
  } else {
    args.push('apps/agent', 'packages/protocol', 'packages/shared')
  }
  return (resolveGit(root, args) ?? '').split('\n').filter(Boolean)
}

function changedFiles(component: 'server' | 'agent', tag: string | null, root: string): string[] {
  const range = tag ? `${tag}..HEAD` : 'HEAD'
  const raw = resolveGit(root, ['diff', '--name-only', range, '--']) ?? ''
  return raw
    .split('\n')
    .filter(Boolean)
    .filter((file) =>
      component === 'server'
        ? file.startsWith('apps/server/') ||
          file.startsWith('apps/web/') ||
          file.startsWith('packages/') ||
          file.startsWith('deploy/')
        : file.startsWith('apps/agent/') || file.startsWith('packages/protocol/'),
    )
}

function classify(subject: string): 'breaking' | 'added' | 'fixed' | 'security' | 'improved' {
  if (/^[a-z]+(\([^)]*\))?!:/.test(subject) || /BREAKING CHANGE/i.test(subject)) return 'breaking'
  if (/^(feat|feature)(\([^)]*\))?:/i.test(subject)) return 'added'
  if (/^(fix|bugfix)(\([^)]*\))?:/i.test(subject)) return 'fixed'
  if (/^security(\([^)]*\))?:/i.test(subject) || /\bsecurity\b/i.test(subject)) return 'security'
  return 'improved'
}

export function generateReleaseNotesDraft(options: {
  component: Exclude<ReleaseComponentName, 'all'>
  version: string
  root?: string
}): string {
  const root = options.root ?? ROOT
  const tag = previousTag(options.component, root)
  const commits = gitLogSince(options.component, tag, root)
  const files = changedFiles(options.component, tag, root)
  const groups: Record<string, string[]> = {
    added: [],
    improved: [],
    fixed: [],
    security: [],
    breaking: [],
  }
  for (const line of commits) {
    const [hash, ...rest] = line.split('|')
    const subject = rest.join('|')
    const kind = classify(subject)
    groups[kind]!.push(`- ${hash} ${subject.replace(/^[a-z]+(\([^)]*\))?!?:\s*/i, '')}`)
  }
  const section = (title: string, items: string[]): string =>
    items.length ? `## ${title}\n\n${items.join('\n')}\n` : ''
  const isBeta = options.version.includes('-')
  const lines = [
    DRAFT_MARKER,
    `# Rackonte ${options.component === 'server' ? 'Server' : 'Agent'} ${options.version}`,
    '',
    tag
      ? `Draft changes since ${tag}. Review every entry and remove inaccurate claims.`
      : 'Draft changes since the beginning of the repository history. Review every entry and remove inaccurate claims.',
    '',
    section('Added', groups.added),
    section('Improved', groups.improved),
    section('Fixed', groups.fixed),
    section('Security', groups.security),
    section('Breaking changes', groups.breaking),
    `## Compatibility\n\n- Channel: ${isBeta ? 'beta' : 'stable'}\n- Changed files: ${files.length} (component-specific and shared packages)\n- API: see version.json (not automatically incremented)\n- Agent protocol: see version.json (not automatically incremented)\n`,
    options.component === 'server'
      ? '## Upgrade instructions\n\n<!-- Describe backup, compatibility and restart steps for native, Docker Compose and Dokploy installations. -->\n\n## Rollback considerations\n\n<!-- Describe how to recover the previous server release and database backup. -->\n'
      : '## Upgrade instructions\n\n<!-- Describe how an administrator downloads the agent artifacts and deploys them separately through rollouts. -->\n\n## Rollback considerations\n\n<!-- Describe rolling back to a retained, verified previous agent release. -->\n',
  ]
  return `${lines
    .filter((line) => line !== undefined)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()}\n`
}

export function listMissingReleaseNotes(root = ROOT): string[] {
  const manifest = JSON.parse(readFileSync(join(root, 'version.json'), 'utf8')) as {
    server: string
    agent: string
  }
  const missing: string[] = []
  for (const [component, version] of [
    ['server', manifest.server],
    ['agent', manifest.agent],
  ] as const) {
    if (!existsSync(releaseNotesPath(component, version, root))) {
      missing.push(`${component}-${version}.md`)
    }
  }
  return missing
}

export function knownReleaseNotesFiles(root = ROOT): string[] {
  const dir = join(root, 'release-notes')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .sort()
}
