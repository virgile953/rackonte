import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto'
import { chmodSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'

export interface VersionManifest {
  schemaVersion: number
  server: string
  agent: string
  api: string
  agentProtocol: number
  databaseMigration: string
  releaseCatalogSchema: number
  releaseManifestSchema: number
}

export type ReleaseComponentName = 'server' | 'agent' | 'all'
export type ReleaseArchitecture = 'amd64' | 'arm64'
export type ReleasePlatform = 'linux' | 'windows'
export type ReleaseChannelName = 'stable' | 'beta' | 'legacy'

export interface ReleaseTarget {
  platform: ReleasePlatform
  architecture: ReleaseArchitecture
}

export const ROOT = resolve(import.meta.dir, '..', '..')
export const SUPPORTED_ARCHITECTURES: ReleaseArchitecture[] = ['amd64', 'arm64']
export const SUPPORTED_RELEASE_PLATFORMS: ReleasePlatform[] = ['linux', 'windows']

/**
 * Release target matrix.
 *
 * - Agent: linux/amd64, linux/arm64 and windows/amd64.
 * - Server: linux/amd64 and linux/arm64 (native server archives stay Linux-only).
 *
 * Trust model: every release catalog and the legacy agent manifest are signed
 * with Rackonte's Ed25519 release key; every artifact (including the Windows
 * .exe) is covered by SHA-256 checksums, the SPDX SBOM and the signed catalog.
 * Rackonte does not claim or require Microsoft Authenticode signatures or
 * certificates for Windows binaries.
 */
export const AGENT_RELEASE_TARGETS: ReleaseTarget[] = [
  { platform: 'linux', architecture: 'amd64' },
  { platform: 'linux', architecture: 'arm64' },
  { platform: 'windows', architecture: 'amd64' },
]
export const SERVER_RELEASE_TARGETS: ReleaseTarget[] = [
  { platform: 'linux', architecture: 'amd64' },
  { platform: 'linux', architecture: 'arm64' },
]

export function isReleasePlatform(value: unknown): value is ReleasePlatform {
  return value === 'linux' || value === 'windows'
}

export function isReleaseArchitecture(value: unknown): value is ReleaseArchitecture {
  return value === 'amd64' || value === 'arm64'
}

export function isSupportedReleaseTarget(
  component: 'server' | 'agent',
  platform: unknown,
  architecture: unknown,
): boolean {
  if (!isReleasePlatform(platform) || !isReleaseArchitecture(architecture)) return false
  const targets = component === 'agent' ? AGENT_RELEASE_TARGETS : SERVER_RELEASE_TARGETS
  return targets.some(
    (target) => target.platform === platform && target.architecture === architecture,
  )
}

export function releaseTargetKey(platform: string, architecture: string): string {
  return `${platform}:${architecture}`
}

export function formatReleaseTarget(
  target: Pick<ReleaseTarget, 'platform' | 'architecture'>,
): string {
  return `${target.platform}/${target.architecture}`
}

/**
 * Validates that bytes are a native Windows PE32+ (x86-64) executable rather
 * than an ELF file or a foreign-architecture/malformed PE wrapped in an .exe
 * name. Rackonte authenticates Windows binaries with Ed25519 signed metadata
 * plus SHA-256 checksums; this structural check prevents platform mix-ups.
 */
export function validateWindowsPeBytes(label: string, bytes: Uint8Array): void {
  const fail = (reason: string): never => {
    throw new Error(`Windows artifact ${label} is not a valid PE32+ AMD64 executable: ${reason}`)
  }
  if (bytes.byteLength < 0x40) fail('file is too small for a DOS header')
  if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) fail('missing MZ DOS header')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const peOffset = view.getUint32(0x3c, true)
  if (peOffset < 0x40 || peOffset + 24 > bytes.byteLength) fail('invalid PE header offset')
  if (
    bytes[peOffset] !== 0x50 ||
    bytes[peOffset + 1] !== 0x45 ||
    bytes[peOffset + 2] !== 0x00 ||
    bytes[peOffset + 3] !== 0x00
  ) {
    fail('missing PE signature')
  }
  const machine = view.getUint16(peOffset + 4, true)
  if (machine !== 0x8664) {
    fail(`unexpected machine 0x${machine.toString(16)}; expected AMD64 (0x8664)`)
  }
  const optionalHeaderSize = view.getUint16(peOffset + 20, true)
  const characteristics = view.getUint16(peOffset + 22, true)
  if ((characteristics & 0x2000) !== 0) fail('PE image is a DLL, expected an executable')
  if ((characteristics & 0x0002) === 0) fail('missing executable image characteristic')
  if (optionalHeaderSize < 70 || peOffset + 24 + optionalHeaderSize > bytes.byteLength) {
    fail('truncated optional header')
  }
  const optionalMagic = view.getUint16(peOffset + 24, true)
  if (optionalMagic !== 0x20b) {
    fail(`optional header magic 0x${optionalMagic.toString(16)} is not PE32+ (0x20b)`)
  }
  const subsystem = view.getUint16(peOffset + 24 + 68, true)
  if (subsystem !== 2 && subsystem !== 3) {
    fail(`subsystem ${subsystem} is not a Windows GUI or console executable`)
  }
}

export async function validateWindowsPeFile(label: string, filePath: string): Promise<void> {
  validateWindowsPeBytes(label, await readFile(filePath))
}

/**
 * Validates that bytes are a native Linux ELF64 little-endian executable for a
 * supported architecture. Used to prevent Linux/Windows or amd64/arm64 target
 * mix-ups at build and verification time.
 */
export function validateLinuxElfBytes(
  label: string,
  bytes: Uint8Array,
  architecture?: string,
): void {
  const fail = (reason: string): never => {
    throw new Error(`Linux artifact ${label} is not a valid ELF64 executable: ${reason}`)
  }
  if (bytes.byteLength < 20) fail('file is too small for an ELF header')
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) {
    fail('missing ELF magic')
  }
  if (bytes[4] !== 2) fail('not a 64-bit ELF binary')
  if (bytes[5] !== 1) fail('not a little-endian ELF binary')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const type = view.getUint16(16, true)
  if (type !== 2 && type !== 3) fail(`ELF type ${type} is not an executable`)
  const machine = view.getUint16(18, true)
  const expected =
    architecture === undefined
      ? undefined
      : architecture === 'amd64'
        ? 0x3e
        : architecture === 'arm64'
          ? 0xb7
          : null
  if (expected === null) fail(`unsupported Linux architecture ${String(architecture)}`)
  if (expected !== undefined) {
    if (machine !== expected) {
      fail(
        `unexpected ELF machine 0x${machine.toString(16)}; expected 0x${expected.toString(16)} for ${architecture}`,
      )
    }
  } else if (machine !== 0x3e && machine !== 0xb7) {
    fail(`unsupported ELF machine 0x${machine.toString(16)}`)
  }
}

export function goVersionSatisfies(
  versionOutput: string,
  minimumMajor: number,
  minimumMinor: number,
): boolean {
  const match = /\bgo(\d+)\.(\d+)(?:\.(\d+))?/.exec(versionOutput)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false
  return major > minimumMajor || (major === minimumMajor && minor >= minimumMinor)
}

export function loadVersionManifest(root = ROOT): VersionManifest {
  const path = join(root, 'version.json')
  if (!existsSync(path)) throw new Error(`Missing authoritative version manifest: ${path}`)
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<VersionManifest>
  for (const key of ['server', 'agent', 'api', 'databaseMigration'] as const) {
    if (typeof parsed[key] !== 'string' || !parsed[key]) {
      throw new Error(`version.json is missing string field "${key}"`)
    }
  }
  if (
    parsed.schemaVersion !== 1 ||
    typeof parsed.agentProtocol !== 'number' ||
    typeof parsed.releaseCatalogSchema !== 'number' ||
    typeof parsed.releaseManifestSchema !== 'number'
  ) {
    throw new Error('version.json has unsupported schema or non-numeric protocol fields')
  }
  return parsed as VersionManifest
}

export function agentBuildVersionPath(root = ROOT): string {
  return join(root, 'apps/agent/internal/buildinfo/version.go')
}

export function readAgentBuildVersion(root = ROOT): string | null {
  const path = agentBuildVersionPath(root)
  if (!existsSync(path)) return null
  const source = readFileSync(path, 'utf8')
  const match = /^var Version = "([^"]+)"/m.exec(source)
  return match?.[1] ?? null
}

/**
 * Resolves the standalone agent build version from the authoritative
 * version.json and fails closed if the Go build-info source drifted.
 */
export function resolveAgentBuildVersion(root = ROOT): string {
  const manifest = loadVersionManifest(root)
  const path = agentBuildVersionPath(root)
  const declared = readAgentBuildVersion(root)
  if (declared === null) {
    throw new Error(
      `Unable to read the agent version from ${path}; expected a line like: var Version = "${manifest.agent}"`,
    )
  }
  if (declared !== manifest.agent) {
    throw new Error(
      `Agent version drift: version.json agent=${manifest.agent} but ${path} declares ${declared}. Keep both in sync (release:prepare updates them together).`,
    )
  }
  return manifest.agent
}

export function parseCliArgs(argv: string[]): {
  flags: Map<string, string | true>
  positional: string[]
} {
  const flags = new Map<string, string | true>()
  const positional: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const equals = token.indexOf('=')
    if (equals > 0) {
      flags.set(token.slice(2, equals), token.slice(equals + 1))
      continue
    }
    const key = token.slice(2)
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(key, next)
      index += 1
    } else {
      flags.set(key, true)
    }
  }
  return { flags, positional }
}

export function flagString(
  flags: Map<string, string | true>,
  name: string,
  fallback?: string,
): string | undefined {
  const value = flags.get(name)
  if (value === undefined) return fallback
  if (value === true) throw new Error(`--${name} requires a value`)
  return value
}

export function resolveGit(root = ROOT, args: string[]): string | null {
  const result = Bun.spawnSync(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) return null
  return result.stdout.toString().trim()
}

export function workingTreeClean(root = ROOT): boolean {
  const status = resolveGit(root, ['status', '--porcelain'])
  return status !== null && status.length === 0
}

export function resolveBuildCommit(flags: Map<string, string | true>, root = ROOT): string {
  const explicit = flagString(flags, 'commit')
  const commit = explicit ?? resolveGit(root, ['rev-parse', 'HEAD'])
  if (!commit || !/^[0-9a-f]{7,40}$/i.test(commit)) {
    throw new Error('Unable to determine a valid source revision; pass --commit <sha>')
  }
  if (explicit && resolveGit(root, ['rev-parse', 'HEAD']) !== explicit) {
    // A commit parameter may be a historical revision. It is used for metadata
    // only; the release process must say clearly that it is not HEAD.
    console.warn(`release: metadata revision ${explicit} differs from HEAD`)
  }
  return commit
}

export function resolveBuildTimestamp(
  flags: Map<string, string | true>,
  root = ROOT,
): { epochSeconds: number; iso: string } {
  const explicit = flagString(flags, 'source-date-epoch') ?? Bun.env.SOURCE_DATE_EPOCH
  let seconds: number
  if (explicit !== undefined) {
    seconds = Number.parseInt(explicit, 10)
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new Error(`SOURCE_DATE_EPOCH/--source-date-epoch must be a non-negative integer`)
    }
  } else {
    const gitTimestamp = resolveGit(root, ['log', '-1', '--format=%ct'])
    seconds = gitTimestamp ? Number.parseInt(gitTimestamp, 10) : 0
    if (!Number.isFinite(seconds) || seconds < 0) seconds = 0
  }
  return { epochSeconds: seconds, iso: new Date(seconds * 1000).toISOString() }
}

export function validateVersionInput(version: string, kind: 'server' | 'agent'): string {
  // Kept independent from the server package to keep release scripts usable
  // without importing application runtime modules.
  const match = version.match(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/,
  )
  if (!match) throw new Error(`Invalid ${kind} semantic version: ${version}`)
  if (kind === 'agent' && Number(match[1]) === 0 && Number(match[2]) === 0) {
    throw new Error(`Agent version lineage is invalid: ${version}`)
  }
  return version
}

export function channelForVersion(version: string, requested?: string): ReleaseChannelName {
  const channel = (requested ?? 'stable') as ReleaseChannelName
  if (channel === 'legacy') return channel
  if (channel !== 'stable' && channel !== 'beta') {
    throw new Error(`Unknown release channel "${requested}"; expected stable, beta or legacy`)
  }
  const prerelease = version.includes('-')
  if (channel === 'stable' && prerelease) {
    throw new Error(
      `Prerelease ${version} cannot be published on the stable channel; use --channel beta`,
    )
  }
  if (channel === 'beta' && !prerelease) {
    throw new Error(
      `Stable version ${version} cannot be published on the beta channel; use --channel stable`,
    )
  }
  return channel
}

export async function sha256File(path: string): Promise<string> {
  const bytes = await readFile(path)
  return createHash('sha256').update(bytes).digest('hex')
}

export function sha256FileSync(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export async function ensureCleanOutput(path: string, force: boolean): Promise<void> {
  if (!existsSync(path)) {
    await mkdir(path, { recursive: true })
    return
  }
  const entries = readdirSync(path)
  if (entries.length === 0) return
  if (!force) {
    throw new Error(
      `Release output already exists and is not empty: ${path}\nUse --force only when deliberately rebuilding into this temporary output directory.`,
    )
  }
  await rm(path, { recursive: true, force: true })
  await mkdir(path, { recursive: true })
}

export function resolveSigningPrivateKey(
  env: Record<string, string | undefined>,
  options: { allowEphemeral: boolean; keyName?: string },
): { key: string; ephemeral: boolean } {
  const keyName = options.keyName ?? 'RELEASE_SIGNING_PRIVATE_KEY'
  const candidates = [env[keyName], env.RELEASE_CATALOG_PRIVATE_KEY, env.AGENT_SIGNING_PRIVATE_KEY]
  for (const candidate of candidates) {
    if (!candidate) continue
    if (existsSync(candidate)) return { key: readFileSync(candidate, 'utf8'), ephemeral: false }
    if (candidate.includes('-----BEGIN PRIVATE KEY-----')) {
      return { key: candidate.replace(/\\n/g, '\n'), ephemeral: false }
    }
  }
  if (!options.allowEphemeral) {
    throw new Error(
      `${keyName} is not configured. Provide a path to an Ed25519 private key file or an inline PEM in the environment. Use --dry-run for an ephemeral test-only key.`,
    )
  }
  const { privateKey } = generateKeyPairSync('ed25519')
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    ephemeral: true,
  }
}

export function resolveVerificationPublicKey(
  env: Record<string, string | undefined>,
  file?: string,
): string | undefined {
  const candidates = [
    file,
    env.RELEASE_CATALOG_PUBLIC_KEY,
    env.AGENT_SIGNING_PUBLIC_KEY,
    env.RELEASE_SIGNING_PUBLIC_KEY,
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8')
    if (candidate.includes('-----BEGIN PUBLIC KEY-----')) {
      return candidate.replace(/\\n/g, '\n')
    }
  }
  return undefined
}

export function signingKeyIdFor(publicKeyPem: string): string {
  // Normalize surrounding whitespace so the key ID is identical whether the
  // PEM came from createPublicKey(), a file with a trailing newline, or JSON.
  return `ed25519:${createHash('sha256').update(publicKeyPem.trim()).digest('hex').slice(0, 16)}`
}

export function signPayload(payload: unknown, privateKeyPem: string): string {
  return sign(null, Buffer.from(JSON.stringify(payload)), privateKeyPem).toString('base64')
}

export function splitPublicKeys(input: string): string[] {
  const matches = input.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g)
  return matches && matches.length > 0 ? matches : [input]
}

export function verifyPayloadSignature(
  payload: unknown,
  signature: string,
  publicKeyPem: string,
  signingKeyId?: string,
): boolean {
  const data = Buffer.from(JSON.stringify(payload))
  const signatureBytes = Buffer.from(signature, 'base64')
  return splitPublicKeys(publicKeyPem).some((key) => {
    if (signingKeyId !== undefined && signingKeyIdFor(key) !== signingKeyId) return false
    try {
      return verify(null, data, key, signatureBytes)
    } catch {
      return false
    }
  })
}

export function publicKeyFromPrivate(privateKeyPem: string): string {
  return createPublicKey(createPrivateKey(privateKeyPem))
    .export({ type: 'spki', format: 'pem' })
    .toString()
}

export async function walkFiles(root: string): Promise<string[]> {
  const result: string[] = []
  async function visit(dir: string): Promise<void> {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await visit(full)
      else if (entry.isFile()) result.push(full)
      else if (entry.isSymbolicLink()) {
        throw new Error(`Release staging refuses symbolic links: ${full}`)
      }
    }
  }
  await visit(root)
  return result.sort()
}

export function fixedPermissions(path: string): void {
  const stats = statSync(path)
  if (stats.isDirectory()) chmodSync(path, 0o755)
  else chmodSync(path, 0o644)
}

export async function deterministicTarGz(
  sourceParent: string,
  sourceName: string,
  destination: string,
  epochSeconds: number,
): Promise<void> {
  const script = `
    set -euo pipefail
    tar --sort=name --mtime="@${epochSeconds}" --owner=0 --group=0 --numeric-owner \
      -C "$1" -cf - "$2" | gzip -n > "$3"
  `
  const result = Bun.spawnSync(
    ['bash', '-c', script, 'tar', sourceParent, sourceName, destination],
    {
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  if (result.exitCode !== 0) {
    throw new Error(`tar failed: ${result.stderr.toString()}`)
  }
}

export async function copyTreeFiltered(
  source: string,
  destination: string,
  filter: (relativePath: string, name: string) => boolean = () => true,
): Promise<void> {
  if (!existsSync(source)) throw new Error(`Required build input is missing: ${source}`)
  for (const file of await walkFiles(source)) {
    const rel = relative(source, file)
    if (!filter(rel, file)) continue
    const target = join(destination, rel)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(file, target)
  }
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
}

export async function writeChecksums(directory: string, files: string[]): Promise<string> {
  const lines: string[] = []
  for (const name of [...files].sort()) {
    lines.push(`${await sha256File(join(directory, name))}  ${name}`)
  }
  const content = `${lines.join('\n')}\n`
  await writeFile(join(directory, 'checksums.txt'), content)
  return content
}

export async function readChecksums(path: string): Promise<Map<string, string>> {
  const content = await readFile(path, 'utf8')
  const map = new Map<string, string>()
  for (const line of content.split('\n')) {
    if (!line.trim()) continue
    const match = line.match(/^([a-f0-9]{64}) {2}(.+)$/)
    if (!match) throw new Error(`Malformed checksums line: ${line}`)
    if (map.has(match[2]!)) throw new Error(`Duplicate checksum entry: ${match[2]}`)
    map.set(match[2]!, match[1]!)
  }
  return map
}
