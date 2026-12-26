#!/usr/bin/env bun
import { existsSync, readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { OFFICIAL_DISTRIBUTION, releaseTagFor } from '../packages/shared/src/distribution.ts'
import type {
  ReleaseCatalogEnvelope,
  ReleaseCatalogPayload,
} from '../packages/shared/src/releases.ts'
import {
  channelForVersion,
  flagString,
  loadVersionManifest,
  parseCliArgs,
  publicKeyFromPrivate,
  type ReleaseChannelName,
  ROOT,
  resolveBuildCommit,
  resolveBuildTimestamp,
  resolveSigningPrivateKey,
  resolveVerificationPublicKey,
  signingKeyIdFor,
  validateVersionInput,
  verifyPayloadSignature,
  workingTreeClean,
  writeChecksums,
} from './lib/release.ts'
import {
  type BuildOptions,
  buildAgentRelease,
  buildServerRelease,
  readCatalogEnvelope,
} from './lib/release-build.ts'
import {
  containerImagesForEntry,
  mergeReleaseCatalog,
  revokeCatalogEntry,
} from './lib/release-catalog.ts'
import { runReleaseDoctor } from './lib/release-doctor.ts'
import { releaseNotesPath, validateReleaseNotes } from './lib/release-notes.ts'
import { prepareRelease } from './lib/release-prepare.ts'
import {
  releaseDirectoriesFromPath,
  verifyReleaseDirectory,
  verifyReleaseSet,
} from './lib/release-verify.ts'

function requireFlag(flags: Map<string, string | true>, name: string, message: string): string {
  const value = flagString(flags, name)
  if (!value) throw new Error(message)
  return value
}

function selectedComponents(flags: Map<string, string | true>): Array<'server' | 'agent'> {
  const component = flagString(flags, 'component', 'all')
  if (component === 'all') return ['server', 'agent']
  if (component === 'server' || component === 'agent') return [component]
  throw new Error(`--component must be server, agent or all; got "${component}"`)
}

function resolveComponentVersion(
  flags: Map<string, string | true>,
  component: 'server' | 'agent',
  manifest: ReturnType<typeof loadVersionManifest>,
): string {
  const specific = flagString(flags, `version-${component}`)
  const shared = flagString(flags, 'version')
  if (specific && shared) {
    throw new Error(`Specify either --version-${component} or --version, not both`)
  }
  const version = specific ?? shared ?? (component === 'server' ? manifest.server : manifest.agent)
  validateVersionInput(version, component)
  return version
}

function isolatedOutputFlag(flags: Map<string, string | true>, fallback: string): string {
  const out = flagString(flags, 'out')
  const output = flagString(flags, 'output')
  if (out && output && resolve(out) !== resolve(output)) {
    throw new Error('Specify either --out or --output, not both with different values')
  }
  return resolve(out ?? output ?? fallback)
}

function signingEnvironment(flags: Map<string, string | true>): Record<string, string | undefined> {
  const keyFile = flagString(flags, 'signing-key')
  if (!keyFile) return Bun.env
  const resolved = resolve(keyFile)
  if (!existsSync(resolved)) throw new Error(`Signing key file not found: ${resolved}`)
  return { ...Bun.env, RELEASE_SIGNING_PRIVATE_KEY: readFileSync(resolved, 'utf8') }
}

function resolveChannel(flags: Map<string, string | true>, version: string): ReleaseChannelName {
  const requested = flagString(flags, 'channel')
  const inferred = requested ?? (version.includes('-') ? 'beta' : 'stable')
  return channelForVersion(version, inferred)
}

function verifyToolchain(component: 'server' | 'agent'): void {
  const bunVersion = Bun.spawnSync(['bun', '--version'], { stdout: 'pipe', stderr: 'pipe' })
  if (bunVersion.exitCode !== 0) throw new Error('Bun is required to build monitoring releases')
  if (component === 'agent') {
    const goVersion = Bun.spawnSync(['go', 'version'], { stdout: 'pipe', stderr: 'pipe' })
    if (goVersion.exitCode !== 0) {
      throw new Error('Go >= 1.27 is required to build agent releases (go was not found on PATH)')
    }
  }
  if (component === 'server' && !existsSync(join(ROOT, 'node_modules'))) {
    throw new Error('Dependencies are not installed. Run `bun install --frozen-lockfile` first.')
  }
}

async function buildCommand(
  flags: Map<string, string | true>,
  options: { ephemeralKey: boolean; allowDirty: boolean; dryRun?: boolean },
): Promise<{ directories: string[]; publicKey?: string }> {
  const manifest = loadVersionManifest()
  const outputRoot = isolatedOutputFlag(flags, join(ROOT, 'dist/releases'))
  const components = selectedComponents(flags)
  const commit = resolveBuildCommit(flags)
  const timestamp = resolveBuildTimestamp(flags)
  const clean = workingTreeClean()
  if (!options.allowDirty && !clean) {
    throw new Error(
      'Working tree is not clean. Commit changes before an official release build, or pass --allow-dirty for an explicitly development-only build.',
    )
  }
  if (!clean) {
    console.warn(
      'release: working tree is dirty; this build will be marked development/non-official',
    )
  }
  const signing = resolveSigningPrivateKey(signingEnvironment(flags), {
    allowEphemeral: options.ephemeralKey,
    keyName: 'RELEASE_SIGNING_PRIVATE_KEY',
  })
  if (signing.ephemeral && !options.allowDirty) {
    throw new Error(
      'An ephemeral test signing key can only be used for dry-runs or explicitly development builds (--allow-dirty)',
    )
  }
  const common = {
    outputRoot,
    commit,
    epochSeconds: timestamp.epochSeconds,
    timestampIso: timestamp.iso,
    signingKey: signing.key,
    ephemeralSigningKey: signing.ephemeral,
    force: Boolean(flags.get('force')),
    allowDirty: options.allowDirty || signing.ephemeral,
    notes: flagString(flags, 'notes'),
    notesFile: flagString(flags, 'notes-file'),
  }
  const directories: string[] = []
  for (const component of components) {
    verifyToolchain(component)
    const version = resolveComponentVersion(flags, component, manifest)
    const channel = resolveChannel(flags, version)
    const optionsForComponent: BuildOptions = { ...common, version, channel }
    const result =
      component === 'server'
        ? await buildServerRelease(optionsForComponent)
        : await buildAgentRelease(optionsForComponent)
    directories.push(result.directory)
    console.log(
      `release: built ${component} ${version} (${channel}) in ${result.directory}` +
        (signing.ephemeral ? ' with ephemeral test key (not official)' : ''),
    )
  }
  const publicKey = publicKeyFromPrivate(signing.key)
  if (options.dryRun) {
    await writeFile(join(outputRoot, 'dry-run-public-key.pem'), publicKey)
  }
  return { directories, publicKey }
}

async function manifestCommand(flags: Map<string, string | true>): Promise<void> {
  const directory = resolve(
    requireFlag(flags, 'release', 'release:manifest requires --release <release-directory>'),
  )
  const catalogPath = join(directory, 'release-catalog.json')
  if (!existsSync(catalogPath)) {
    throw new Error(`No existing release catalog found at ${catalogPath}; run release:build first`)
  }
  const envelope = await readCatalogEnvelope(catalogPath)
  const signing = resolveSigningPrivateKey(signingEnvironment(flags), {
    allowEphemeral: false,
    keyName: 'RELEASE_SIGNING_PRIVATE_KEY',
  })
  const { signPayload } = await import('./lib/release.ts')
  const payload: ReleaseCatalogPayload = envelope.payload
  const next: ReleaseCatalogEnvelope = {
    schemaVersion: envelope.schemaVersion,
    payload,
    signature: signPayload(payload, signing.key),
    signingKeyId: envelope.signingKeyId,
  }
  await writeFile(catalogPath, `${JSON.stringify(next, null, 2)}\n`)
  const files = (await import('./lib/release.ts')).walkFiles
  const list = (await files(directory)).map((file) => file.slice(directory.length + 1))
  await writeChecksums(directory, list)
  console.log(
    `release: manifest refreshed for ${payload.releases[0]?.component}@${payload.releases[0]?.version}`,
  )
}

async function verifyCommand(
  flags: Map<string, string | true>,
  positional: string[],
): Promise<void> {
  const path = resolve(
    positional[0]
      ? positional[0]
      : isolatedOutputFlag(flags, flagString(flags, 'path', join(ROOT, 'dist/releases'))!),
  )
  const publicKey = resolveVerificationPublicKey(
    Bun.env,
    flagString(flags, 'public-key') ?? flagString(flags, 'key'),
  )
  const results = await verifyReleaseSet(path, {
    publicKey,
    allowUnsigned: Boolean(flags.get('allow-unsigned')),
    requireOfficialFiles: Boolean(flags.get('require-official')),
  })
  for (const result of results) {
    console.log(
      `ok ${result.component}@${result.version} channel=${result.channel} files=${result.files} catalogSigned=${result.catalogSigned} legacyManifestSigned=${result.legacyManifestSigned ?? 'n/a'} official=${result.official}`,
    )
  }
}

async function dryRunCommand(flags: Map<string, string | true>): Promise<void> {
  const explicitOut = flags.has('out') || flags.has('output')
  const outputRoot = isolatedOutputFlag(
    flags,
    join(tmpdir(), `monitoring-release-dry-run-${Date.now()}`),
  )
  if (!explicitOut) flags.set('out', outputRoot)
  const keep = Boolean(flags.get('keep'))
  let succeeded = false
  try {
    console.log('release: preflight (development dry-run; ephemeral test signature)')
    const protocol = Bun.spawnSync(['bun', 'run', 'test:protocol'], {
      cwd: ROOT,
      stdout: 'inherit',
      stderr: 'inherit',
    })
    if (protocol.exitCode !== 0) throw new Error('Protocol compatibility preflight failed')
    const { publicKey } = await buildCommand(flags, {
      ephemeralKey: true,
      allowDirty: true,
      dryRun: true,
    })
    if (!publicKey) throw new Error('Dry-run did not produce a verification key')
    const results = await verifyReleaseSet(outputRoot, { publicKey })
    for (const result of results) {
      console.log(
        `dry-run verified ${result.component}@${result.version} signed=${result.catalogSigned}`,
      )
    }
    console.log(`release: dry-run completed in ${outputRoot} (no publication performed)`)
    succeeded = true
  } finally {
    if (!keep && !explicitOut && succeeded) await rm(outputRoot, { recursive: true, force: true })
  }
}

const [command = 'help', ...rest] = process.argv.slice(2)
const { flags, positional } = parseCliArgs(rest)

try {
  switch (command) {
    case 'build':
    case 'package': {
      const allowDirty = Boolean(flags.get('allow-dirty'))
      const ephemeral = Boolean(flags.get('ephemeral-key'))
      const { directories, publicKey } = await buildCommand(flags, {
        ephemeralKey: ephemeral,
        allowDirty: allowDirty || ephemeral,
      })
      if (publicKey && (ephemeral || allowDirty)) {
        const outDir = isolatedOutputFlag(flags, join(ROOT, 'dist/releases'))
        await writeFile(join(outDir, 'test-public-key.pem'), publicKey)
      }
      const verifyKey = resolveVerificationPublicKey(
        Bun.env,
        flagString(flags, 'public-key') ?? flagString(flags, 'key'),
      )
      if (verifyKey || ephemeral) {
        for (const directory of directories) {
          const result = await verifyReleaseDirectory(directory, {
            publicKey: verifyKey ?? publicKey,
            allowUnsigned: Boolean(flags.get('allow-unsigned')) || ephemeral,
          })
          console.log(`release: verified ${result.component}@${result.version}`)
        }
      } else {
        console.warn(
          'release: verify skipped because no trusted verification public key was provided',
        )
      }
      break
    }
    case 'manifest':
      await manifestCommand(flags)
      break
    case 'verify':
      await verifyCommand(flags, positional)
      break
    case 'dry-run':
      await dryRunCommand(flags)
      break
    case 'inspect': {
      const path = resolve(flagString(flags, 'path', join(ROOT, 'dist/releases'))!)
      const env = await readCatalogEnvelope(
        join(releaseDirectoriesFromPath(path)[0] ?? path, 'release-catalog.json'),
      )
      console.log(JSON.stringify(env, null, 2))
      break
    }
    case 'prepare': {
      const component = positional[0]
      const bump = positional[1]
      if (component !== 'server' && component !== 'agent') {
        throw new Error(
          'release:prepare requires component server|agent and a bump or semantic version',
        )
      }
      if (!bump)
        throw new Error(
          'release:prepare requires patch|minor|major|prerelease or an explicit version',
        )
      const result = await prepareRelease({
        component,
        bumpOrVersion: bump,
        dryRun: Boolean(flags.get('dry-run')),
        allowDirty: Boolean(flags.get('allow-dirty')) || Boolean(flags.get('dry-run')),
      })
      console.log(
        `release: ${result.component} ${result.currentVersion} -> ${result.version} (${result.channel}) tag=${result.tag}${flags.get('dry-run') ? ' [dry-run]' : ''}`,
      )
      console.log(
        `release: notes ${result.notesPath}${result.wroteNotes ? ' (draft created)' : ''}`,
      )
      if (!result.wroteNotes) console.log(result.notes)
      console.log(
        'release: nothing was published. Review notes, commit the preparation, then publish by pushing the tag.',
      )
      break
    }
    case 'validate': {
      const manifest = loadVersionManifest()
      const errors: string[] = []
      const tag = flagString(flags, 'tag')
      let components: Array<'server' | 'agent'> = selectedComponents(flags)
      if (tag) {
        const match = /^(server|agent)-v(.+)$/.exec(tag)
        if (!match)
          errors.push(
            `Invalid release tag "${tag}": expected server-v<version> or agent-v<version>`,
          )
        else {
          components = [match[1] as 'server' | 'agent']
          const expected = match[1] === 'server' ? manifest.server : manifest.agent
          if (match[2] !== expected) {
            errors.push(`Tag ${tag} does not match version.json ${match[1]} version ${expected}`)
          }
        }
      }
      for (const component of components) {
        const version = component === 'server' ? manifest.server : manifest.agent
        const notesPath = releaseNotesPath(component, version)
        if (!existsSync(notesPath)) {
          errors.push(`Missing release notes: ${notesPath}`)
          continue
        }
        const validation = validateReleaseNotes(
          component,
          version,
          await Bun.file(notesPath).text(),
        )
        errors.push(...validation.errors.map((error) => `${component} ${version}: ${error}`))
        const channel = flagString(flags, 'channel', version.includes('-') ? 'beta' : 'stable')
        channelForVersion(version, channel)
      }
      const releaseDir = flagString(flags, 'release')
      if (releaseDir) {
        const publicKey = resolveVerificationPublicKey(
          Bun.env,
          flagString(flags, 'public-key') ?? flagString(flags, 'key'),
        )
        if (!publicKey && !flags.get('allow-unsigned'))
          errors.push('No trusted verification public key configured')
        else {
          for (const result of await verifyReleaseSet(resolve(releaseDir), {
            publicKey,
            allowUnsigned: Boolean(flags.get('allow-unsigned')),
            requireOfficialFiles: Boolean(flags.get('require-official')),
          })) {
            console.log(`release: verified ${result.component}@${result.version}`)
          }
        }
      }
      for (const error of errors) console.error(`release: validation: ${error}`)
      if (errors.length) process.exit(1)
      console.log(`release: validation passed for ${components.join(', ')}`)
      break
    }
    case 'doctor': {
      const checks = runReleaseDoctor()
      for (const check of checks) {
        const icon = check.status === 'ok' ? 'ok  ' : check.status === 'warn' ? 'warn' : 'FAIL'
        console.log(`${icon} ${check.name}: ${check.detail}`)
      }
      if (checks.some((check) => check.status === 'fail')) process.exitCode = 1
      break
    }
    case 'catalog': {
      const subcommand = positional[0] ?? 'merge'
      const signing = resolveSigningPrivateKey(signingEnvironment(flags), {
        allowEphemeral: false,
        keyName: 'RELEASE_SIGNING_PRIVATE_KEY',
      })
      const publicKey = publicKeyFromPrivate(signing.key)
      const keyId = signingKeyIdFor(publicKey)
      const existingPath = flagString(flags, 'catalog')
      const existing =
        existingPath && existsSync(existingPath) ? await readCatalogEnvelope(existingPath) : null
      if (existing) {
        const trustedKeysFile =
          flagString(flags, 'trusted-keys') ?? join(ROOT, 'config/official-release-keys.json')
        let trustedPublicKeys: string[] = []
        if (existsSync(trustedKeysFile)) {
          try {
            const parsed = JSON.parse(readFileSync(trustedKeysFile, 'utf8')) as {
              keys?: Array<{ publicKey?: string; status?: string }>
            }
            trustedPublicKeys = (parsed.keys ?? [])
              .filter(
                (entry) =>
                  typeof entry.publicKey === 'string' &&
                  (entry.status === undefined || entry.status === 'active'),
              )
              .map((entry) => entry.publicKey!)
          } catch {
            throw new Error(`Unable to read trusted public keys from ${trustedKeysFile}`)
          }
        }
        const valid = await verifyPayloadSignature(existing.payload, existing.signature, publicKey)
        const rotated = trustedPublicKeys.some((key) =>
          verifyPayloadSignature(existing.payload, existing.signature, key),
        )
        if (!valid && !rotated && !flags.get('allow-key-rotation')) {
          throw new Error(
            'Existing catalog signature is not valid for the configured signing key or any active trusted public key',
          )
        }
      }
      if (subcommand === 'revoke') {
        const component = flagString(flags, 'component')
        const version = flagString(flags, 'version')
        const reason = flagString(flags, 'reason')
        if (!existing || !component || !version || !reason) {
          throw new Error(
            'release:catalog revoke requires --catalog, --component, --version and --reason',
          )
        }
        const next = revokeCatalogEntry(
          existing,
          component as 'server' | 'agent',
          version,
          reason,
          signing.key,
        )
        const out = flagString(flags, 'out') ?? existingPath!
        await writeFile(out, `${JSON.stringify(next, null, 2)}\n`)
        console.log(
          `release: revoked ${component}@${version}; catalog generation ${next.payload.generation}`,
        )
        break
      }
      const releaseDir = resolve(
        requireFlag(flags, 'release', 'release:catalog requires --release <release-directory>'),
      )
      const single = await readCatalogEnvelope(join(releaseDir, 'release-catalog.json'))
      const entry = single.payload.releases[0]
      if (!entry) throw new Error('Release catalog has no entry')
      const containerDigest = flagString(flags, 'container-digest')
      const containerImage = flagString(
        flags,
        'container-image',
        OFFICIAL_DISTRIBUTION.containerImage,
      )
      const containerImages =
        containerDigest && entry.component === 'server'
          ? containerImagesForEntry(entry, containerImage, containerDigest)
          : undefined
      const next = mergeReleaseCatalog({
        existing,
        entries: [entry],
        signingKey: signing.key,
        signingKeyId: keyId,
        distribution: OFFICIAL_DISTRIBUTION.identity,
        artifactBaseUrl: flagString(flags, 'artifact-base-url'),
        allowOlderVersion: Boolean(flags.get('allow-older-version')),
        allowRestoreLowerGeneration: Boolean(flags.get('allow-restore-generation')),
        containerImages,
      })
      const out =
        flagString(flags, 'out') ?? existingPath ?? join(ROOT, 'dist/release-catalog.json')
      await writeFile(out, `${JSON.stringify(next, null, 2)}\n`)
      console.log(
        `release: catalog generation ${next.payload.generation} with ${next.payload.releases.length} releases written to ${out}`,
      )
      break
    }
    case 'publish': {
      const tag = flagString(flags, 'tag')
      const commit = resolveGit(ROOT, ['rev-parse', 'HEAD'])
      if (!tag) throw new Error('release:publish requires --tag server-v<version>|agent-v<version>')
      const match = /^(server|agent)-v(.+)$/.exec(tag)
      if (!match) throw new Error(`Invalid release tag: ${tag}`)
      const component = match[1] as 'server' | 'agent'
      const version = match[2]!
      const manifest = loadVersionManifest()
      const expected = component === 'server' ? manifest.server : manifest.agent
      if (version !== expected)
        throw new Error(
          `Tag ${tag} does not match ${component} version ${expected} in version.json`,
        )
      if (releaseTagFor(component, version) !== tag)
        throw new Error('Unexpected canonical tag mismatch')
      const notesPath = releaseNotesPath(component, version)
      if (!existsSync(notesPath)) throw new Error(`Missing release notes: ${notesPath}`)
      const validation = validateReleaseNotes(component, version, await Bun.file(notesPath).text())
      if (!validation.valid) throw new Error(validation.errors.join('; '))
      const releaseDir = resolve(
        flagString(flags, 'release', join(ROOT, 'dist/releases', component, version))!,
      )
      const confirmed =
        Boolean(flags.get('confirm-publish')) &&
        flagString(flags, 'confirm-tag') === tag &&
        flagString(flags, 'confirm-commit') === commit
      if (!confirmed) {
        console.log('release: publish plan (dry-run; no changes made)')
        console.log(`  1. validate commit ${commit}, tag ${tag}, version ${version}`)
        console.log(`  2. verify signed artifacts in ${releaseDir}`)
        console.log(
          `  3. publish GitHub Release ${tag} with checksums, SBOM, manifest and archives`,
        )
        if (component === 'server')
          console.log(
            `  4. publish immutable GHCR image tags for ${version} (never move latest for beta/older)`,
          )
        console.log('  5. merge and sign release-catalog.json (shared concurrency lock)')
        console.log('  6. publish catalog to GitHub Pages last and verify remote content')
        console.log('Pass --confirm-publish --confirm-tag <tag> --confirm-commit <sha> to execute.')
        break
      }
      throw new Error(
        'Interactive release:publish execution is disabled; run the official GitHub Actions publication workflow after activating signing and environments.',
      )
    }
    default:
      console.log(`Usage:
  bun run release:build [--component server|agent|all] [--version <semver>] [--channel stable|beta|legacy] [--signing-key <file>] [--out <dir>|--output <dir>]
  bun run release:build:server / release:build:agent ...
  bun run release:manifest --release <dir>
  bun run release:verify [<path>] [--out <dir>|--output <dir>] [--public-key <pem-file>] [--allow-unsigned]
  bun run release:dry-run [--component ...] [--out <dir>|--output <dir>] [--keep]
  bun run release:package ...
  bun run release:prepare server|agent patch|minor|major|prerelease|<semver> [--dry-run]
  bun run release:validate [--tag <component-vX>] [--release <dir>] [--public-key <file>]
  bun run release:doctor
  bun run release:catalog merge --release <dir> [--catalog <file>] [--out <file>] [--container-digest <sha256>]
  bun run release:catalog revoke --catalog <file> --component server|agent --version <semver> --reason <text>
  bun run release:publish --tag server-v<version> [--release <dir>]

Agent releases build linux/amd64, linux/arm64 and windows/amd64 with
CGO_ENABLED=0 -trimpath -buildvcs=false and version/commit timestamp ldflags.
Catalog names: monitoring-agent-linux-amd64, monitoring-agent-linux-arm64,
monitoring-agent-windows-amd64.exe. Server releases remain linux-only.
Trust model: Ed25519 signatures over the signed release catalog and legacy
agent manifest (exact JSON.stringify(manifest.releases) bytes) plus SHA-256
checksums and SPDX SBOM cover every artifact, including the Windows .exe.
Rackonte does not claim or require Microsoft Authenticode signatures/certs.
`)
      if (command !== 'help') process.exitCode = 1
  }
} catch (error) {
  console.error(`release: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
