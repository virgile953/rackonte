#!/usr/bin/env bun
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { OFFICIAL_DISTRIBUTION } from '../packages/shared/src/distribution.ts'
import type {
  ReleaseCatalogEntry,
  ReleaseCatalogEnvelope,
} from '../packages/shared/src/releases.ts'
import {
  flagString,
  parseCliArgs,
  publicKeyFromPrivate,
  ROOT,
  resolveSigningPrivateKey,
  signingKeyIdFor,
} from './lib/release.ts'
import {
  canonicalEntryKey,
  containerImagesForEntry,
  mergeReleaseCatalog,
  validateCatalogConsistency,
  verifyCatalogEnvelopeWithKeys,
} from './lib/release-catalog.ts'

let repositoryRoot = ROOT

function git(
  args: string[],
  cwd = repositoryRoot,
): { ok: boolean; stdout: string; stderr: string } {
  const result = Bun.spawnSync(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    ok: result.exitCode === 0,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
  }
}

function gitOrThrow(args: string[], cwd = repositoryRoot): string {
  const result = git(args, cwd)
  if (!result.ok) throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`)
  return result.stdout
}

function readCatalogFile(file: string): ReleaseCatalogEnvelope | null {
  if (!existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8')) as ReleaseCatalogEnvelope
}

function readTrustedKeys(file: string): string[] {
  if (!existsSync(file)) return []
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
    keys?: Array<{ publicKey?: string; status?: string }>
  }
  return (parsed.keys ?? [])
    .filter(
      (entry) =>
        typeof entry.publicKey === 'string' &&
        (entry.status === undefined || entry.status === 'active'),
    )
    .map((entry) => entry.publicKey!)
}

function readReleaseEntry(directory: string): ReleaseCatalogEntry {
  const catalog = readCatalogFile(join(directory, 'release-catalog.json'))
  if (!catalog || catalog.payload.releases.length !== 1) {
    throw new Error(
      `Release directory ${directory} does not contain a single-entry release catalog`,
    )
  }
  return catalog.payload.releases[0]!
}

type RemoteKind = 'local' | 'network'

function runningUnderTestHarness(): boolean {
  if (process.env.NODE_ENV === 'test' || process.env.BUN_TEST) return true
  try {
    let pid = process.ppid
    for (let depth = 0; depth < 6 && pid > 1; depth += 1) {
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
      if (/\b(bun test|bun-test|playwright|vitest)\b/.test(cmdline)) return true
      const status = readFileSync(`/proc/${pid}/status`, 'utf8')
      const match = /^PPid:\s+(\d+)/m.exec(status)
      if (!match) break
      pid = Number(match[1])
    }
  } catch {
    // If process ancestry cannot be inspected, fall back to environment checks.
  }
  return false
}

function inspectOriginRemote(): { kind: RemoteKind; url: string; repository: string | null } {
  const remote = git(['remote', 'get-url', 'origin'])
  if (!remote.ok || !remote.stdout) {
    throw new Error('Catalog publication requires an explicit git origin remote')
  }
  const url = remote.stdout
  const isLocal =
    url.startsWith('/') ||
    url.startsWith('./') ||
    url.startsWith('../') ||
    url.startsWith('file://') ||
    (!url.includes('://') && !/^[^/\s]+@[^:]+:/.test(url))
  if (isLocal) return { kind: 'local', url, repository: null }
  let repository: string | null = null
  const httpsMatch = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url)
  const sshMatch = /^(?:ssh:\/\/git@|git@)github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(url)
  const match = httpsMatch ?? sshMatch
  if (match) repository = `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}`
  return { kind: 'network', url, repository }
}

function assertRemoteSafety(writeIntent: boolean): ReturnType<typeof inspectOriginRemote> {
  const remote = inspectOriginRemote()
  if (remote.kind === 'local') return remote
  const expected =
    `${OFFICIAL_DISTRIBUTION.owner}/${OFFICIAL_DISTRIBUTION.repository}`.toLowerCase()
  if (remote.repository !== expected) {
    throw new Error(
      `Refusing unexpected network git remote for catalog publication (expected ${expected}); use a disposable local bare repository for tests`,
    )
  }
  if (!writeIntent) return remote
  if (!flags.get('allow-remote-push')) {
    throw new Error(
      'Refusing network catalog push without explicit --allow-remote-push (in addition to --confirm-push). Use a local bare repository for tests.',
    )
  }
  if (runningUnderTestHarness()) {
    throw new Error(
      'Refusing network catalog push from a test runtime; tests must use isolated local bare repositories',
    )
  }
  return remote
}

function remoteBranchExists(): boolean {
  const result = git(['ls-remote', '--exit-code', '--heads', 'origin', 'gh-pages'])
  return result.ok
}

function fetchRemoteBranch(worktree: string | null): boolean {
  if (!remoteBranchExists()) return false
  gitOrThrow(['fetch', 'origin', '+refs/heads/gh-pages:refs/remotes/origin/gh-pages'])
  if (worktree) {
    const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], worktree)
    if (branch.ok) {
      gitOrThrow(['checkout', '--detach', 'refs/remotes/origin/gh-pages'], worktree)
    } else {
      gitOrThrow(['reset', '--hard', 'refs/remotes/origin/gh-pages'], worktree)
    }
  }
  return true
}

function readRemoteCatalog(): ReleaseCatalogEnvelope | null {
  if (!remoteBranchExists()) return null
  gitOrThrow(['fetch', 'origin', '+refs/heads/gh-pages:refs/remotes/origin/gh-pages'])
  const shown = git(['show', 'refs/remotes/origin/gh-pages:release-catalog.json'])
  if (!shown.ok) {
    if (/does not exist|exists on disk, but not in|path .* not in/.test(shown.stderr)) return null
    throw new Error(`Unable to read gh-pages release catalog: ${shown.stderr}`)
  }
  return JSON.parse(shown.stdout) as ReleaseCatalogEnvelope
}

const { flags } = parseCliArgs(process.argv.slice(2))
if (flags.get('help')) {
  console.log(`Usage: bun run scripts/release-catalog-publish.ts \\
  --component server|agent --version <semver> --release-dir <verified-release-dir> \\
  [--container-digest <sha256>] [--container-image <image>] \\
  [--trusted-keys config/official-release-keys.json] [--key-file <private-key.pem>] \\
  [--artifact-base-url <https-base>] [--repo-root <git-root>] [--preflight-only] [--confirm-push] [--allow-remote-push] [--max-attempts 10]
Verifies the existing catalog with active trusted keys, merges immutably, signs and
pushes the persistent gh-pages catalog with optimistic git push retries. --preflight-only
performs all validation without writing or pushing.
Network pushes to the official GitHub repository additionally require --allow-remote-push
and are refused from test runtimes; tests must use disposable local bare repositories.`)
  process.exit(0)
}
const repoRootFlag = flagString(flags, 'repo-root')
if (repoRootFlag) repositoryRoot = resolve(repoRootFlag)
const component = flagString(flags, 'component')
if (component !== 'server' && component !== 'agent') {
  throw new Error('--component must be server or agent')
}
const version = flagString(flags, 'version')
if (!version) throw new Error('--version is required')
const releaseDir = resolve(flagString(flags, 'release-dir') ?? '')
if (!existsSync(join(releaseDir, 'release-catalog.json'))) {
  throw new Error('--release-dir must point to a verified release directory')
}
const preflightOnly = Boolean(flags.get('preflight-only'))
if (!preflightOnly && !flags.get('confirm-push')) {
  throw new Error(
    'Refusing to push a catalog commit without --confirm-push. Use --preflight-only to validate without writing.',
  )
}
assertRemoteSafety(!preflightOnly)
const attemptLimit = Number(flagString(flags, 'max-attempts') ?? '10')
if (!Number.isInteger(attemptLimit) || attemptLimit < 1 || attemptLimit > 30) {
  throw new Error('--max-attempts must be between 1 and 30')
}
const keyFile = flagString(flags, 'key-file')
const signing = resolveSigningPrivateKey(
  keyFile ? { ...Bun.env, RELEASE_SIGNING_PRIVATE_KEY: readFileSync(keyFile, 'utf8') } : Bun.env,
  { allowEphemeral: false, keyName: 'RELEASE_SIGNING_PRIVATE_KEY' },
)
const publicKey = publicKeyFromPrivate(signing.key)
const keyId = signingKeyIdFor(publicKey)
const trustedKeysFile = resolve(
  flagString(flags, 'trusted-keys') ?? join(repositoryRoot, 'config/official-release-keys.json'),
)
const trustedKeys = [...new Set([...readTrustedKeys(trustedKeysFile), publicKey])]
const entry = readReleaseEntry(releaseDir)
if (entry.component !== component || entry.version !== version) {
  throw new Error(
    `Release directory contains ${entry.component}@${entry.version}, expected ${component}@${version}`,
  )
}
const containerDigest = flagString(flags, 'container-digest')
if (containerDigest && component === 'agent') {
  throw new Error('Container image digest metadata is only valid for server releases')
}
const containerImages =
  component === 'server' && containerDigest
    ? containerImagesForEntry(
        entry,
        flagString(flags, 'container-image') ?? OFFICIAL_DISTRIBUTION.containerImage,
        containerDigest,
      )
    : undefined
const mergeOptions = {
  entries: [containerImages ? { ...entry, containerImages } : entry],
  signingKey: signing.key,
  signingKeyId: keyId,
  distribution: OFFICIAL_DISTRIBUTION.identity,
  artifactBaseUrl: flagString(flags, 'artifact-base-url'),
}

function validateExisting(existing: ReleaseCatalogEnvelope): void {
  const errors = validateCatalogConsistency(existing)
  if (errors.length) throw new Error(`Existing gh-pages catalog is invalid: ${errors.join('; ')}`)
  if (!verifyCatalogEnvelopeWithKeys(existing, trustedKeys)) {
    throw new Error(
      'Existing gh-pages catalog signature is not valid for any active trusted public key',
    )
  }
}

if (preflightOnly) {
  const existing = readRemoteCatalog()
  if (existing) validateExisting(existing)
  const existingEntry = existing?.payload.releases.find(
    (item) => canonicalEntryKey(item) === canonicalEntryKey(entry),
  )
  const already = Boolean(existingEntry)
  // Always run the same merge validation used by publication. For an existing
  // version this enforces immutable artifacts/metadata even during preflight;
  // for a new version it enforces version progression and catalog validity.
  // Server preflight runs before the image build/reuse step, so when no new
  // container digest is known yet compare against the already-published image
  // metadata (the publication step re-validates the final digest).
  const preflightOptions =
    component === 'server' && !containerImages && existingEntry?.containerImages
      ? {
          ...mergeOptions,
          entries: [{ ...entry, containerImages: existingEntry.containerImages }],
        }
      : mergeOptions
  mergeReleaseCatalog({ existing, ...preflightOptions })
  console.log(
    `release:catalog-publish: preflight passed (${existing ? `generation ${existing.payload.generation ?? 'legacy'}` : 'no existing catalog'}; ${already ? 'release already published' : 'release will be added'})`,
  )
  process.exit(0)
}

if (component === 'server' && (!containerImages || containerImages.length === 0)) {
  throw new Error(
    'Server catalog publication requires --container-digest with the immutable image digest',
  )
}

const parent = mkdtempSync(join(tmpdir(), 'rackonte-catalog-publish-'))
const worktree = join(parent, 'pages')
let worktreeCreated = false
let succeeded = false
try {
  for (let attempt = 1; attempt <= attemptLimit; attempt += 1) {
    const hasRemote = fetchRemoteBranch(worktreeCreated ? worktree : null)
    if (!worktreeCreated) {
      if (hasRemote) {
        gitOrThrow(['worktree', 'add', '--detach', worktree, 'refs/remotes/origin/gh-pages'])
      } else {
        mkdirSync(parent, { recursive: true })
        gitOrThrow(['worktree', 'add', '--detach', worktree, 'HEAD'])
        gitOrThrow(
          ['checkout', '--orphan', `gh-pages-publish-${process.pid}-${Date.now()}`],
          worktree,
        )
        git(['rm', '-rf', '.'], worktree)
        gitOrThrow(['clean', '-fdx'], worktree)
      }
      worktreeCreated = true
    } else if (hasRemote) {
      // fetchRemoteBranch already reset/checked out the latest remote commit above.
    } else if (attempt === 1 || !existsSync(join(worktree, '.git'))) {
      throw new Error('gh-pages worktree is unexpectedly unavailable')
    }
    const catalogPath = join(worktree, 'release-catalog.json')
    const existing = readCatalogFile(catalogPath)
    if (existing) validateExisting(existing)
    const existingEntry = existing?.payload.releases.find(
      (item) => canonicalEntryKey(item) === canonicalEntryKey(entry),
    )
    if (existingEntry) {
      // mergeReleaseCatalog enforces that an existing version identity is byte-for-byte
      // identical in artifacts, container digests and metadata; it rejects mutation.
      mergeReleaseCatalog({ existing, ...mergeOptions })
      console.log(
        `release:catalog-publish: ${component}@${version} already present and immutable in gh-pages; reusing generation ${existing?.payload.generation ?? 'legacy'}`,
      )
      succeeded = true
      break
    }
    const next = mergeReleaseCatalog({ existing, ...mergeOptions })
    writeFileSync(catalogPath, `${JSON.stringify(next, null, 2)}\n`)
    if (!existsSync(join(worktree, '.nojekyll'))) writeFileSync(join(worktree, '.nojekyll'), '')
    gitOrThrow(['add', 'release-catalog.json', '.nojekyll'], worktree)
    gitOrThrow(
      [
        '-c',
        'user.name=rackonte-release-bot',
        '-c',
        'user.email=rackonte-release-bot@users.noreply.github.com',
        'commit',
        '-m',
        `chore(release): publish ${component} ${version} catalog`,
      ],
      worktree,
    )
    assertRemoteSafety(true)
    const push = git(['push', 'origin', 'HEAD:refs/heads/gh-pages'], worktree)
    if (!push.ok) {
      if (
        /non-fast-forward|fetch first|rejected|failed to push/i.test(
          `${push.stderr}\n${push.stdout}`,
        )
      ) {
        console.warn(
          `release:catalog-publish: concurrent catalog update detected (attempt ${attempt}/${attemptLimit}); rebasing and retrying`,
        )
        continue
      }
      throw new Error(`git push to gh-pages failed: ${push.stderr || push.stdout}`)
    }
    console.log(
      `release:catalog-publish: published ${component}@${version} as catalog generation ${next.payload.generation} (${next.payload.releases.length} entries)`,
    )
    succeeded = true
    break
  }
  if (!succeeded) {
    throw new Error(
      `Unable to publish catalog after ${attemptLimit} attempts due to concurrent updates; retry the release workflow`,
    )
  }
} finally {
  if (worktreeCreated) {
    const removed = git(['worktree', 'remove', '--force', worktree])
    if (!removed.ok) git(['worktree', 'prune'])
  }
  rmSync(parent, { recursive: true, force: true })
}
