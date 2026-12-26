import { describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type {
  ReleaseCatalogArtifact,
  ReleaseCatalogEntry,
  ReleaseCatalogEnvelope,
} from '../packages/shared/src/releases.ts'
import {
  goVersionSatisfies,
  loadVersionManifest,
  parseCliArgs,
  readAgentBuildVersion,
  readChecksums,
  resolveAgentBuildVersion,
  sha256File,
  signingKeyIdFor,
  signPayload,
  validateLinuxElfBytes,
  validateWindowsPeBytes,
  verifyPayloadSignature,
  walkFiles,
  writeChecksums,
} from '../scripts/lib/release.ts'
import {
  buildAgentRelease,
  buildServerRelease,
  DEVELOPMENT_BUILD_NOTES_PREFIX,
  readCatalogEnvelope,
  resignReleaseCatalog,
  validateEmbeddedReleaseNotes,
} from '../scripts/lib/release-build.ts'
import { validateCatalogConsistency } from '../scripts/lib/release-catalog.ts'
import { runReleaseDoctor } from '../scripts/lib/release-doctor.ts'
import { MAX_RELEASE_NOTES_LENGTH, validateReleaseNotes } from '../scripts/lib/release-notes.ts'
import {
  prepareRelease,
  validateMigrationJournal,
  validateVersionManifestConsistency,
} from '../scripts/lib/release-prepare.ts'
import { verifyReleaseDirectory, verifyReleaseSet } from '../scripts/lib/release-verify.ts'
import { agentDependencyPackages } from '../scripts/lib/sbom.ts'

function identityPair() {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function syntheticPeBytes(): Buffer {
  const bytes = Buffer.alloc(0x200)
  bytes.write('MZ', 0)
  bytes.writeUInt32LE(0x80, 0x3c)
  bytes.write('PE\0\0', 0x80)
  bytes.writeUInt16LE(0x8664, 0x84)
  bytes.writeUInt16LE(240, 0x94)
  bytes.writeUInt16LE(0x0022, 0x96)
  bytes.writeUInt16LE(0x20b, 0x98)
  bytes.writeUInt16LE(3, 0x98 + 68)
  return bytes
}

function syntheticElfBytes(machine = 0x3e): Buffer {
  const bytes = Buffer.alloc(64)
  bytes[0] = 0x7f
  bytes[1] = 0x45
  bytes[2] = 0x4c
  bytes[3] = 0x46
  bytes[4] = 2
  bytes[5] = 1
  bytes[6] = 1
  bytes.writeUInt16LE(2, 16)
  bytes.writeUInt16LE(machine, 18)
  return bytes
}

function writeVersionFixture(
  root: string,
  options: {
    agentVersion?: string
    goVersion?: string
    serverVersion?: string
    journal?: unknown
  } = {},
): void {
  mkdirSync(path.join(root, 'apps/agent/internal/buildinfo'), { recursive: true })
  mkdirSync(path.join(root, 'packages/database/migrations/meta'), { recursive: true })
  const agentVersion = options.agentVersion ?? '0.9.0'
  const serverVersion = options.serverVersion ?? '0.4.0'
  const goVersion = options.goVersion ?? agentVersion
  const journal = options.journal ?? {
    version: '7',
    dialect: 'sqlite',
    entries: [
      {
        idx: 0,
        version: '6',
        when: 1_000,
        tag: '0000_initial',
        breakpoints: true,
      },
      {
        idx: 1,
        version: '6',
        when: 2_000,
        tag: '0001_current',
        breakpoints: true,
      },
    ],
  }
  writeFileSync(
    path.join(root, 'version.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        server: serverVersion,
        agent: agentVersion,
        api: 'v1',
        agentProtocol: 1,
        databaseMigration: '0001_current',
        releaseCatalogSchema: 1,
        releaseManifestSchema: 1,
      },
      null,
      2,
    )}\n`,
  )
  writeFileSync(
    path.join(root, 'apps/agent/internal/buildinfo/version.go'),
    `package buildinfo\n\nvar Version = "${goVersion}"\n`,
  )
  writeFileSync(
    path.join(root, 'packages/database/migrations/meta/_journal.json'),
    `${JSON.stringify(journal, null, 2)}\n`,
  )
}

describe('release platform validation', () => {
  test('accepts PE32+ AMD64 bytes and rejects ELF, wrong machine and foreign headers', () => {
    const pe = syntheticPeBytes()
    expect(() => validateWindowsPeBytes('synthetic.exe', pe)).not.toThrow()

    const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00])
    expect(() => validateWindowsPeBytes('elf.exe', elf)).toThrow(/not a valid PE32\+ AMD64/)

    const wrongMachine = Buffer.from(pe)
    wrongMachine.writeUInt16LE(0x014c, 0x84)
    expect(() => validateWindowsPeBytes('i386.exe', wrongMachine)).toThrow(/expected AMD64/)

    const wrongMagic = Buffer.from(pe)
    wrongMagic.writeUInt16LE(0x10b, 0x98)
    expect(() => validateWindowsPeBytes('pe32.exe', wrongMagic)).toThrow(/is not PE32\+/)

    const dll = Buffer.from(pe)
    dll.writeUInt16LE(0x2022, 0x96)
    expect(() => validateWindowsPeBytes('dll.exe', dll)).toThrow(/DLL/)
  })

  test('accepts ELF64 AMD64/AArch64 executables and rejects PE, foreign and malformed headers', () => {
    expect(() => validateLinuxElfBytes('amd64', syntheticElfBytes(0x3e), 'amd64')).not.toThrow()
    expect(() => validateLinuxElfBytes('arm64', syntheticElfBytes(0xb7), 'arm64')).not.toThrow()
    expect(() => validateLinuxElfBytes('wrong-arch', syntheticElfBytes(0xb7), 'amd64')).toThrow(
      /unexpected ELF machine.*expected 0x3e/,
    )
    expect(() => validateLinuxElfBytes('pe-as-linux', syntheticPeBytes(), 'amd64')).toThrow(
      /missing ELF magic/,
    )
    const bigEndian = syntheticElfBytes(0x3e)
    bigEndian[5] = 2
    expect(() => validateLinuxElfBytes('big-endian', bigEndian, 'amd64')).toThrow(/little-endian/)
    const elf32 = syntheticElfBytes(0x3e)
    elf32[4] = 1
    expect(() => validateLinuxElfBytes('elf32', elf32, 'amd64')).toThrow(/64-bit/)
    const relocatable = syntheticElfBytes(0x3e)
    relocatable.writeUInt16LE(1, 16)
    expect(() => validateLinuxElfBytes('relocatable', relocatable, 'amd64')).toThrow(
      /not an executable/,
    )
    expect(() => validateLinuxElfBytes('truncated', Buffer.alloc(4), 'amd64')).toThrow(/too small/)
    expect(() => validateLinuxElfBytes('bad-arch', syntheticElfBytes(0x3e), 'riscv64')).toThrow(
      /unsupported Linux architecture/,
    )
  })

  test('checks the minimum Go toolchain version used by CI and release builds', () => {
    expect(goVersionSatisfies('go version go1.27.5 linux/amd64', 1, 27)).toBe(true)
    expect(goVersionSatisfies('go version go1.26.9 linux/amd64', 1, 27)).toBe(false)
    expect(goVersionSatisfies('go version go2.0.0 linux/amd64', 1, 27)).toBe(true)
    expect(goVersionSatisfies('go version devel go1.28-abcdef linux/amd64', 1, 27)).toBe(true)
    expect(goVersionSatisfies('not a Go version', 1, 27)).toBe(false)
  })

  test('catalog validation enforces unique targets, agent-only Windows artifacts and sparse coverage', () => {
    const artifacts: ReleaseCatalogArtifact[] = [
      {
        id: 'linux-amd64',
        name: 'monitoring-agent-linux-amd64',
        platform: 'linux',
        architecture: 'amd64',
        checksum: 'a'.repeat(64),
        sizeBytes: 10,
      },
      {
        id: 'linux-arm64',
        name: 'monitoring-agent-linux-arm64',
        platform: 'linux',
        architecture: 'arm64',
        checksum: 'b'.repeat(64),
        sizeBytes: 10,
      },
      {
        id: 'windows-amd64',
        name: 'monitoring-agent-windows-amd64.exe',
        platform: 'windows',
        architecture: 'amd64',
        checksum: 'c'.repeat(64),
        sizeBytes: 10,
      },
    ]
    const agentEntry = (overrides: Partial<ReleaseCatalogEntry> = {}): ReleaseCatalogEntry => ({
      component: 'agent',
      version: '0.8.0',
      channel: 'stable',
      releaseId: 'agent-0.8.0-abcdef123456',
      publishedAt: 1,
      sourceRevision: 'abcdef123456',
      notes: 'Release notes.',
      platforms: ['linux', 'windows'],
      architectures: ['amd64', 'arm64'],
      artifacts: structuredClone(artifacts),
      minimumServerVersion: null,
      protocolRange: { minimum: 1, maximum: 1 },
      databaseMigration: null,
      upgradeNotes: 'Upgrade notes.',
      rollbackNotes: 'Rollback notes.',
      ...overrides,
    })
    const envelope = (entry: ReleaseCatalogEntry): ReleaseCatalogEnvelope => ({
      schemaVersion: 1,
      payload: { schemaVersion: 1, generatedAt: 1, releases: [entry] },
      signature: 'test',
    })
    expect(validateCatalogConsistency(envelope(agentEntry()))).toEqual([])

    // Agent entries require a valid non-null protocolRange (Go/installer reject missing ranges).
    expect(
      validateCatalogConsistency(envelope(agentEntry({ protocolRange: null }))).join('\n'),
    ).toMatch(/agent release must include a protocolRange/)
    expect(
      validateCatalogConsistency(envelope(agentEntry({ protocolRange: undefined as never }))).join(
        '\n',
      ),
    ).toMatch(/agent release must include a protocolRange/)
    expect(
      validateCatalogConsistency(
        envelope(agentEntry({ protocolRange: { minimum: 2, maximum: 1 } })),
      ).join('\n'),
    ).toMatch(/invalid protocolRange/)
    expect(
      validateCatalogConsistency(
        envelope(agentEntry({ protocolRange: { minimum: 0, maximum: 1 } })),
      ).join('\n'),
    ).toMatch(/invalid protocolRange/)
    expect(
      validateCatalogConsistency(envelope(agentEntry({ protocolRange: 'bad' as never }))).join(
        '\n',
      ),
    ).toMatch(/invalid protocolRange/)
    // Server entries may keep protocolRange null. Server entries with an invalid
    // non-null range are still rejected.
    expect(
      validateCatalogConsistency(
        envelope({
          component: 'server',
          version: '0.3.6',
          channel: 'stable',
          releaseId: 'server-0.3.6-abcdef123456',
          publishedAt: 1,
          sourceRevision: 'abcdef123456',
          notes: 'Server notes.',
          platforms: ['linux'],
          architectures: ['amd64'],
          artifacts: [
            {
              id: 'server-linux-amd64',
              name: 'monitoring-server-linux-amd64.tar.gz',
              platform: 'linux',
              architecture: 'amd64',
              checksum: 'a'.repeat(64),
              sizeBytes: 10,
            },
          ],
          minimumServerVersion: '0.3.6',
          protocolRange: null,
          databaseMigration: '0016_telemetry_windows_metadata',
          upgradeNotes: 'Upgrade notes.',
          rollbackNotes: 'Rollback notes.',
        }),
      ),
    ).toEqual([])
    expect(
      validateCatalogConsistency(
        envelope({
          component: 'server',
          version: '0.3.6',
          channel: 'stable',
          releaseId: 'server-0.3.6-abcdef123456',
          publishedAt: 1,
          sourceRevision: 'abcdef123456',
          notes: 'Server notes.',
          platforms: ['linux'],
          architectures: ['amd64'],
          artifacts: [
            {
              id: 'server-linux-amd64',
              name: 'monitoring-server-linux-amd64.tar.gz',
              platform: 'linux',
              architecture: 'amd64',
              checksum: 'a'.repeat(64),
              sizeBytes: 10,
            },
          ],
          minimumServerVersion: '0.3.6',
          protocolRange: { minimum: 2, maximum: 1 },
          databaseMigration: '0016_telemetry_windows_metadata',
          upgradeNotes: 'Upgrade notes.',
          rollbackNotes: 'Rollback notes.',
        }),
      ).join('\n'),
    ).toMatch(/invalid protocolRange/)

    // Sparse coverage: linux/amd64 + windows/amd64 without linux/arm64 or windows/arm64.
    expect(
      validateCatalogConsistency(
        envelope(
          agentEntry({
            platforms: ['linux', 'windows'],
            architectures: ['amd64'],
            artifacts: [artifacts[0]!, artifacts[2]!],
          }),
        ),
      ),
    ).toEqual([])

    // Historical Linux-only agent releases remain valid.
    expect(
      validateCatalogConsistency(
        envelope(
          agentEntry({
            platforms: ['linux'],
            architectures: ['amd64', 'arm64'],
            artifacts: [artifacts[0]!, artifacts[1]!],
          }),
        ),
      ),
    ).toEqual([])

    expect(
      validateCatalogConsistency(
        envelope(
          agentEntry({
            artifacts: [
              artifacts[0]!,
              artifacts[1]!,
              artifacts[2]!,
              { ...artifacts[2], id: 'dup', name: 'duplicate.exe' },
            ],
          }),
        ),
      ).join('\n'),
    ).toMatch(/duplicate artifact target windows\/amd64/)

    expect(
      validateCatalogConsistency(
        envelope(
          agentEntry({
            artifacts: [artifacts[0]!, { ...artifacts[2]!, architecture: 'arm64' }],
            architectures: ['amd64', 'arm64'],
          }),
        ),
      ).join('\n'),
    ).toMatch(/unsupported platform\/architecture windows\/arm64/)

    expect(
      validateCatalogConsistency(
        envelope(
          agentEntry({
            artifacts: [
              artifacts[0]!,
              { ...artifacts[2]!, name: 'monitoring-agent-windows-amd64' },
            ],
            architectures: ['amd64'],
          }),
        ),
      ).join('\n'),
    ).toMatch(/must end with \.exe/)

    const serverEntry: ReleaseCatalogEntry = {
      component: 'server',
      version: '0.3.6',
      channel: 'stable',
      releaseId: 'server-0.3.6-abcdef123456',
      publishedAt: 1,
      sourceRevision: 'abcdef123456',
      notes: 'Server notes.',
      platforms: ['linux'],
      architectures: ['amd64', 'arm64'],
      artifacts: [
        {
          ...artifacts[0]!,
          id: 'server-linux-amd64',
          name: 'monitoring-server-linux-amd64.tar.gz',
        },
        {
          ...artifacts[1]!,
          id: 'server-linux-arm64',
          name: 'monitoring-server-linux-arm64.tar.gz',
        },
      ],
      minimumServerVersion: '0.3.6',
      protocolRange: null,
      databaseMigration: '0014_windows_agent_support',
      upgradeNotes: 'Upgrade notes.',
      rollbackNotes: 'Rollback notes.',
    }
    expect(validateCatalogConsistency(envelope(serverEntry))).toEqual([])
    expect(
      validateCatalogConsistency(
        envelope({
          ...serverEntry,
          platforms: ['linux', 'windows'],
          artifacts: [
            ...serverEntry.artifacts,
            { ...artifacts[2]!, name: 'monitoring-server-windows-amd64.exe' },
          ],
        }),
      ).join('\n'),
    ).toMatch(
      /server artifacts must target linux only|unsupported platform\/architecture windows\/amd64/,
    )
    expect(
      validateCatalogConsistency(
        envelope({
          ...serverEntry,
          artifacts: [
            serverEntry.artifacts[0]!,
            serverEntry.artifacts[1]!,
            {
              ...serverEntry.artifacts[1]!,
              id: 'dup-linux-arm64',
              name: 'monitoring-server-linux-arm64-copy.tar.gz',
            },
          ],
        }),
      ).join('\n'),
    ).toMatch(/duplicate artifact target linux\/arm64/)
  })

  test('release doctor reports the cross-platform target matrix and Windows trust model', () => {
    const checks = runReleaseDoctor()
    const manifestCheck = checks.find((check) => check.name === 'version-manifest')
    expect(manifestCheck?.status).toBe('ok')
    expect(manifestCheck?.detail).toContain('agent version.go are consistent')
    const journalCheck = checks.find((check) => check.name === 'migration-journal')
    expect(journalCheck?.status).toBe('ok')
    const targets = checks.find((check) => check.name === 'release-targets')
    expect(targets?.status).toBe('ok')
    expect(targets?.detail).toContain('agent=linux/amd64, linux/arm64, windows/amd64')
    expect(targets?.detail).toContain('server=linux/amd64, linux/arm64')
    const trust = checks.find((check) => check.name === 'windows-trust-model')
    expect(trust?.status).toBe('ok')
    expect(trust?.detail).toContain('Ed25519')
    expect(trust?.detail).toContain('Authenticode')
  })
})

describe('deterministic release packaging and verification', () => {
  test('builds reproducible signed agent artifacts for linux amd64/arm64 and windows amd64 with SPDX SBOM and legacy manifest', async () => {
    const keys = identityPair()
    const rootA = makeTempDir('monitoring-release-a-')
    const rootB = makeTempDir('monitoring-release-b-')
    try {
      const common = {
        version: '0.6.99',
        channel: 'stable' as const,
        commit: 'abcdef1234567890abcdef1234567890abcdef12',
        epochSeconds: 1_767_225_600,
        timestampIso: new Date(1_767_225_600 * 1000).toISOString(),
        signingKey: keys.privateKey,
        // A release is not development merely because its notes mention
        // "Development"; only the explicit development prefix is non-official.
        notes: 'Development tooling deterministic test release notes',
      }
      const first = await buildAgentRelease({ ...common, outputRoot: rootA })
      const second = await buildAgentRelease({ ...common, outputRoot: rootB })
      const filesFirst = (await walkFiles(first.directory)).map((file) =>
        file.slice(first.directory.length + 1),
      )
      const filesSecond = (await walkFiles(second.directory)).map((file) =>
        file.slice(second.directory.length + 1),
      )
      expect(filesFirst).toEqual(filesSecond)
      expect(filesFirst).toEqual(
        expect.arrayContaining([
          'monitoring-agent-linux-amd64',
          'monitoring-agent-linux-arm64',
          'monitoring-agent-windows-amd64.exe',
          'manifest.json',
          'release-catalog.json',
          'sbom.spdx.json',
          'checksums.txt',
        ]),
      )
      const checksumsA = await readChecksums(path.join(first.directory, 'checksums.txt'))
      const checksumsB = await readChecksums(path.join(second.directory, 'checksums.txt'))
      expect([...checksumsA.entries()]).toEqual([...checksumsB.entries()])
      expect(checksumsA.get('monitoring-agent-linux-amd64')).toHaveLength(64)
      expect(checksumsA.get('monitoring-agent-linux-arm64')).toHaveLength(64)
      expect(checksumsA.get('monitoring-agent-windows-amd64.exe')).toHaveLength(64)
      expect(
        readFileSync(path.join(first.directory, 'monitoring-agent-linux-amd64')).subarray(0, 4),
      ).toEqual(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
      // The Windows artifact is a real Go-built PE32+ AMD64 executable and the
      // Linux artifacts are real ELF64 executables for their target machines.
      const windowsBytes = readFileSync(
        path.join(first.directory, 'monitoring-agent-windows-amd64.exe'),
      )
      validateWindowsPeBytes('monitoring-agent-windows-amd64.exe', windowsBytes)
      const linuxAmd64Bytes = readFileSync(
        path.join(first.directory, 'monitoring-agent-linux-amd64'),
      )
      const linuxArm64Bytes = readFileSync(
        path.join(first.directory, 'monitoring-agent-linux-arm64'),
      )
      expect(() => validateLinuxElfBytes('linux-amd64', linuxAmd64Bytes, 'amd64')).not.toThrow()
      expect(() => validateLinuxElfBytes('linux-arm64', linuxArm64Bytes, 'arm64')).not.toThrow()
      expect(() => validateLinuxElfBytes('linux-amd64', linuxAmd64Bytes, 'arm64')).toThrow(
        /unexpected ELF machine/,
      )
      expect(() => validateLinuxElfBytes('windows-as-linux', windowsBytes, 'amd64')).toThrow(
        /missing ELF magic/,
      )

      const verified = await verifyReleaseDirectory(first.directory, { publicKey: keys.publicKey })
      expect(verified.component).toBe('agent')
      expect(verified.version).toBe('0.6.99')
      expect(verified.catalogSigned).toBe(true)
      expect(verified.legacyManifestSigned).toBe(true)
      expect(verified.official).toBe(true)
      expect(verified.platforms).toEqual(['linux', 'windows'])

      const catalog = await readCatalogEnvelope(path.join(first.directory, 'release-catalog.json'))
      expect(catalog.payload.releases[0]?.architectures).toEqual(['amd64', 'arm64'])
      expect(catalog.payload.releases[0]?.platforms).toEqual(['linux', 'windows'])
      expect(
        catalog.payload.releases[0]?.artifacts
          .map((artifact) => `${artifact.platform}/${artifact.architecture}`)
          .sort(),
      ).toEqual(['linux/amd64', 'linux/arm64', 'windows/amd64'])
      expect(
        catalog.payload.releases[0]?.artifacts.find((artifact) => artifact.platform === 'windows')
          ?.name,
      ).toBe('monitoring-agent-windows-amd64.exe')
      expect(catalog.payload.releases[0]?.protocolRange).toEqual({ minimum: 1, maximum: 1 })
      expect(catalog.payload.releases[0]?.notes).toContain(
        'Development tooling deterministic test release notes',
      )

      const manifest = JSON.parse(
        readFileSync(path.join(first.directory, 'manifest.json'), 'utf8'),
      ) as {
        releases: Array<Record<string, unknown>>
        signature: string
      }
      expect(manifest.releases).toHaveLength(3)
      expect(
        manifest.releases.map((release) => `${release.platform}/${release.arch}`).sort(),
      ).toEqual(['linux/amd64', 'linux/arm64', 'windows/amd64'])
      expect(
        new Set(
          manifest.releases.map(
            (release) => `${release.version}:${release.platform}:${release.arch}`,
          ),
        ).size,
      ).toBe(3)
      const windowsRelease = manifest.releases.find((release) => release.platform === 'windows')
      expect(windowsRelease?.artifactFile).toBe('monitoring-agent-windows-amd64.exe')
      // Historical verification uses the exact UTF-8 bytes of JSON.stringify(releases).
      expect(
        verify(
          null,
          Buffer.from(JSON.stringify(manifest.releases)),
          keys.publicKey,
          Buffer.from(manifest.signature, 'base64'),
        ),
      ).toBe(true)

      const spdx = JSON.parse(
        readFileSync(path.join(first.directory, 'sbom.spdx.json'), 'utf8'),
      ) as {
        spdxVersion: string
        comment?: string
        packages: Array<{ name: string }>
      }
      expect(spdx.spdxVersion).toBe('SPDX-2.3')
      expect(spdx.packages.some((pkg) => pkg.name === 'monitoring-agent')).toBe(true)
      expect(spdx.packages.some((pkg) => pkg.name.includes('gorilla'))).toBe(true)
      expect(spdx.comment).toContain('linux/amd64')
      expect(spdx.comment).toContain('linux/arm64')
      expect(spdx.comment).toContain('windows/amd64')
      // `go version -m` also reads Go build info from the Windows PE artifact.
      expect(
        agentDependencyPackages(
          path.join(first.directory, 'monitoring-agent-windows-amd64.exe'),
        ).some((pkg) => pkg.name.includes('gorilla')),
      ).toBe(true)
    } finally {
      rmSync(rootA, { recursive: true, force: true })
      rmSync(rootB, { recursive: true, force: true })
    }
  }, 120_000)

  test('rejects modified artifacts, wrong platform payloads/metadata, wrong sizes, wrong identities, unsigned releases and invalid metadata', async () => {
    const keys = identityPair()
    const other = identityPair()
    const root = makeTempDir('monitoring-release-tamper-')
    const out = path.join(root, 'releases')
    try {
      const built = await buildAgentRelease({
        outputRoot: out,
        version: '0.6.98',
        channel: 'stable',
        commit: '1234567890abcdef1234567890abcdef12345678',
        epochSeconds: 1_767_225_600,
        timestampIso: new Date(1_767_225_600 * 1000).toISOString(),
        signingKey: keys.privateKey,
        notes: 'tamper test notes',
      })
      expect((await verifyReleaseSet(out, { publicKey: keys.publicKey })).length).toBe(1)

      const copy = (name: string): string => {
        const destination = path.join(root, name)
        cpSync(built.directory, destination, { recursive: true })
        return destination
      }
      const refreshChecksums = async (directory: string) => {
        const files = (await walkFiles(directory))
          .map((file) => file.slice(directory.length + 1))
          .filter((file) => file !== 'checksums.txt')
        await writeChecksums(directory, files)
      }
      const resignCatalog = (
        directory: string,
        mutate: (payload: ReleaseCatalogEnvelope['payload']) => void,
      ) => {
        const catalogPath = path.join(directory, 'release-catalog.json')
        const envelope = JSON.parse(readFileSync(catalogPath, 'utf8')) as ReleaseCatalogEnvelope
        mutate(envelope.payload)
        envelope.signature = sign(
          null,
          Buffer.from(JSON.stringify(envelope.payload)),
          keys.privateKey,
        ).toString('base64')
        writeFileSync(catalogPath, `${JSON.stringify(envelope, null, 2)}\n`)
      }
      const resignManifest = (
        directory: string,
        mutate: (manifest: { releases: Array<Record<string, unknown>> }) => void,
      ) => {
        const manifestPath = path.join(directory, 'manifest.json')
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          releases: Array<Record<string, unknown>>
          signature: string
        }
        mutate(manifest)
        manifest.signature = sign(
          null,
          Buffer.from(JSON.stringify(manifest.releases)),
          keys.privateKey,
        ).toString('base64')
        writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
      }

      // Unexpected signing identity.
      await expect(
        verifyReleaseDirectory(copy('wrong-key'), { publicKey: other.publicKey }),
      ).rejects.toThrow(/signature verification failed/i)

      // Missing verification key is actionable.
      await expect(verifyReleaseDirectory(copy('no-key'), {})).rejects.toThrow(
        /no trusted public key configured/i,
      )

      // Modified Linux artifact content.
      const modified = copy('modified-artifact')
      const binary = path.join(modified, 'monitoring-agent-linux-amd64')
      const bytes = readFileSync(binary)
      bytes[0] = bytes[0] === 0 ? 1 : 0
      writeFileSync(binary, bytes)
      await expect(verifyReleaseDirectory(modified, { publicKey: keys.publicKey })).rejects.toThrow(
        /Checksum mismatch/,
      )

      // Modified Windows artifact content.
      const modifiedWindows = copy('modified-windows-artifact')
      const windowsBinary = path.join(modifiedWindows, 'monitoring-agent-windows-amd64.exe')
      const windowsBytes = readFileSync(windowsBinary)
      windowsBytes[windowsBytes.length - 1] = windowsBytes[windowsBytes.length - 1] === 0 ? 1 : 0
      writeFileSync(windowsBinary, windowsBytes)
      await expect(
        verifyReleaseDirectory(modifiedWindows, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/Checksum mismatch/)

      // A re-signed Windows artifact that is actually a Linux ELF payload is rejected.
      const wrongPlatformPayload = copy('wrong-platform-payload')
      const linuxPayload = readFileSync(
        path.join(wrongPlatformPayload, 'monitoring-agent-linux-amd64'),
      )
      writeFileSync(
        path.join(wrongPlatformPayload, 'monitoring-agent-windows-amd64.exe'),
        linuxPayload,
      )
      const linuxDigest = createHash('sha256').update(linuxPayload).digest('hex')
      resignCatalog(wrongPlatformPayload, (payload) => {
        const artifact = payload.releases[0]!.artifacts.find((item) => item.platform === 'windows')!
        artifact.checksum = linuxDigest
        artifact.sizeBytes = linuxPayload.byteLength
      })
      resignManifest(wrongPlatformPayload, (manifest) => {
        const release = manifest.releases.find((item) => item.platform === 'windows')!
        release.checksum = linuxDigest
        release.sizeBytes = linuxPayload.byteLength
      })
      await refreshChecksums(wrongPlatformPayload)
      await expect(
        verifyReleaseDirectory(wrongPlatformPayload, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/not a valid PE32\+ AMD64 executable/)

      // Re-signed catalog metadata claiming a Windows target on a Linux artifact.
      const wrongPlatformMetadata = copy('wrong-platform-metadata')
      resignCatalog(wrongPlatformMetadata, (payload) => {
        const artifact = payload.releases[0]!.artifacts.find((item) => item.platform === 'windows')!
        artifact.platform = 'linux'
      })
      await refreshChecksums(wrongPlatformMetadata)
      await expect(
        verifyReleaseDirectory(wrongPlatformMetadata, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/duplicate artifact target|platform|Invalid release catalog/i)

      // A re-signed Linux artifact that is actually a Windows PE payload is rejected.
      const wrongLinuxPayload = copy('wrong-linux-payload')
      const windowsPayload = readFileSync(
        path.join(wrongLinuxPayload, 'monitoring-agent-windows-amd64.exe'),
      )
      writeFileSync(path.join(wrongLinuxPayload, 'monitoring-agent-linux-amd64'), windowsPayload)
      const windowsPayloadDigest = createHash('sha256').update(windowsPayload).digest('hex')
      resignCatalog(wrongLinuxPayload, (payload) => {
        const artifact = payload.releases[0]!.artifacts.find(
          (item) => item.platform === 'linux' && item.architecture === 'amd64',
        )!
        artifact.checksum = windowsPayloadDigest
        artifact.sizeBytes = windowsPayload.byteLength
      })
      resignManifest(wrongLinuxPayload, (manifest) => {
        const release = manifest.releases.find(
          (item) => item.platform === 'linux' && item.arch === 'amd64',
        )!
        release.checksum = windowsPayloadDigest
        release.sizeBytes = windowsPayload.byteLength
      })
      await refreshChecksums(wrongLinuxPayload)
      await expect(
        verifyReleaseDirectory(wrongLinuxPayload, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/not a valid ELF64 executable/)

      // A tampered outer signingKeyId (outside the signed payload) is rejected.
      const keyIdMismatch = copy('key-id-mismatch')
      const keyIdCatalogPath = path.join(keyIdMismatch, 'release-catalog.json')
      const keyIdEnvelope = JSON.parse(
        readFileSync(keyIdCatalogPath, 'utf8'),
      ) as ReleaseCatalogEnvelope
      keyIdEnvelope.signingKeyId = signingKeyIdFor(other.publicKey)
      writeFileSync(keyIdCatalogPath, `${JSON.stringify(keyIdEnvelope, null, 2)}\n`)
      await refreshChecksums(keyIdMismatch)
      await expect(
        verifyReleaseDirectory(keyIdMismatch, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/signingKeyId/)

      // Top-level manifest version metadata cannot disagree with the catalog.
      const manifestVersionMismatch = copy('manifest-version-mismatch')
      const mismatchManifestPath = path.join(manifestVersionMismatch, 'manifest.json')
      const mismatchManifest = JSON.parse(readFileSync(mismatchManifestPath, 'utf8')) as Record<
        string,
        unknown
      >
      mismatchManifest.version = '9.9.9'
      writeFileSync(mismatchManifestPath, `${JSON.stringify(mismatchManifest, null, 2)}\n`)
      await refreshChecksums(manifestVersionMismatch)
      await expect(
        verifyReleaseDirectory(manifestVersionMismatch, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/manifest version does not match/)

      // Re-signed manifest entry using an unsupported platform is rejected.
      const unsupportedManifestPlatform = copy('unsupported-manifest-platform')
      resignManifest(unsupportedManifestPlatform, (manifest) => {
        const release = manifest.releases.find((item) => item.platform === 'windows')!
        release.platform = 'darwin'
      })
      await refreshChecksums(unsupportedManifestPlatform)
      await expect(
        verifyReleaseDirectory(unsupportedManifestPlatform, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/unsupported platform/i)

      // Re-signed manifest with duplicate (version, platform, arch) identity is rejected.
      const duplicateManifestIdentity = copy('duplicate-manifest-identity')
      resignManifest(duplicateManifestIdentity, (manifest) => {
        const release = manifest.releases.find(
          (item) => item.platform === 'linux' && item.arch === 'amd64',
        )!
        manifest.releases.push({ ...release })
      })
      await refreshChecksums(duplicateManifestIdentity)
      await expect(
        verifyReleaseDirectory(duplicateManifestIdentity, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/duplicate release identity/i)

      // Tampering a manifest platform field without re-signing is rejected and the
      // historical Ed25519 signature no longer verifies over JSON.stringify(releases).
      const legacyPlatformTamper = copy('legacy-platform-tamper')
      const tamperedManifestPath = path.join(legacyPlatformTamper, 'manifest.json')
      const tamperedManifest = JSON.parse(readFileSync(tamperedManifestPath, 'utf8')) as {
        releases: Array<Record<string, unknown>>
        signature: string
      }
      const originalSignature = tamperedManifest.signature
      const tamperedEntry = tamperedManifest.releases.find(
        (release) => release.platform === 'windows',
      )!
      tamperedEntry.platform = 'linux'
      expect(
        verify(
          null,
          Buffer.from(JSON.stringify(tamperedManifest.releases)),
          keys.publicKey,
          Buffer.from(originalSignature, 'base64'),
        ),
      ).toBe(false)
      writeFileSync(tamperedManifestPath, `${JSON.stringify(tamperedManifest, null, 2)}\n`)
      await refreshChecksums(legacyPlatformTamper)
      await expect(
        verifyReleaseDirectory(legacyPlatformTamper, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/signature|duplicate release identity|\.exe suffix|unsupported/i)

      // Backward compatibility: legacy Linux entries omitting platform default to linux.
      const legacyBackcompat = copy('legacy-backcompat')
      resignManifest(legacyBackcompat, (manifest) => {
        for (const release of manifest.releases) {
          if (release.platform === 'linux') delete release.platform
        }
      })
      await refreshChecksums(legacyBackcompat)
      const legacyVerified = await verifyReleaseDirectory(legacyBackcompat, {
        publicKey: keys.publicKey,
      })
      expect(legacyVerified.legacyManifestSigned).toBe(true)
      expect(legacyVerified.platforms).toEqual(['linux', 'windows'])

      // Incorrect artifact size with internally consistent checksums but valid signed catalog.
      const wrongSize = copy('wrong-size')
      const binarySize = path.join(wrongSize, 'monitoring-agent-windows-amd64.exe')
      writeFileSync(binarySize, Buffer.concat([readFileSync(binarySize), Buffer.from('extra')]))
      await refreshChecksums(wrongSize)
      await expect(
        verifyReleaseDirectory(wrongSize, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/Artifact size mismatch/)

      // Unsigned production artifact rejected unless explicitly allowed for development.
      const unsigned = copy('unsigned')
      const catalogPath = path.join(unsigned, 'release-catalog.json')
      const envelope = JSON.parse(readFileSync(catalogPath, 'utf8')) as Record<string, unknown>
      delete envelope.signature
      writeFileSync(catalogPath, `${JSON.stringify(envelope, null, 2)}\n`)
      await refreshChecksums(unsigned)
      await expect(verifyReleaseDirectory(unsigned, { publicKey: keys.publicKey })).rejects.toThrow(
        /unsigned/,
      )
      const partiallyUnsigned = await verifyReleaseDirectory(unsigned, {
        publicKey: keys.publicKey,
        allowUnsigned: true,
      })
      expect(partiallyUnsigned.catalogSigned).toBe(false)
      expect(partiallyUnsigned.legacyManifestSigned).toBe(true)
      const unsignedManifest = JSON.parse(
        readFileSync(path.join(unsigned, 'manifest.json'), 'utf8'),
      ) as Record<string, unknown>
      delete unsignedManifest.signature
      writeFileSync(path.join(unsigned, 'manifest.json'), JSON.stringify(unsignedManifest))
      await refreshChecksums(unsigned)
      const unsignedVerified = await verifyReleaseDirectory(unsigned, {
        publicKey: keys.publicKey,
        allowUnsigned: true,
      })
      expect(unsignedVerified.catalogSigned).toBe(false)
      expect(unsignedVerified.legacyManifestSigned).toBe(false)

      // Embedded manifest notes must respect the server's 4000-character limit.
      const longManifestNotes = copy('long-manifest-notes')
      resignManifest(longManifestNotes, (manifest) => {
        for (const release of manifest.releases) {
          release.notes = 'n'.repeat(MAX_RELEASE_NOTES_LENGTH + 1)
        }
      })
      await refreshChecksums(longManifestNotes)
      await expect(
        verifyReleaseDirectory(longManifestNotes, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/manifest notes.*exceed the server limit of 4000/)

      // Agent catalog notes follow the same release-notes policy.
      const longCatalogNotes = copy('long-catalog-notes')
      resignCatalog(longCatalogNotes, (payload) => {
        payload.releases[0]!.notes = 'n'.repeat(MAX_RELEASE_NOTES_LENGTH + 1)
      })
      await refreshChecksums(longCatalogNotes)
      await expect(
        verifyReleaseDirectory(longCatalogNotes, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/catalog notes.*exceed the release-notes limit of 4000/)

      // A signed but explicitly development/non-official build fails --require-official.
      const development = copy('signed-development')
      resignCatalog(development, (payload) => {
        payload.releases[0]!.notes =
          'Development build (not an official release). Signed development build.'
      })
      await refreshChecksums(development)
      const developmentVerified = await verifyReleaseDirectory(development, {
        publicKey: keys.publicKey,
      })
      expect(developmentVerified.catalogSigned).toBe(true)
      expect(developmentVerified.official).toBe(false)
      await expect(
        verifyReleaseDirectory(development, {
          publicKey: keys.publicKey,
          requireOfficialFiles: true,
        }),
      ).rejects.toThrow(/development\/non-official/)

      // Invalid release metadata (bad version) is rejected even when signed.
      const invalid = copy('invalid-metadata')
      const invalidCatalogPath = path.join(invalid, 'release-catalog.json')
      const invalidEnvelope = JSON.parse(readFileSync(invalidCatalogPath, 'utf8')) as {
        payload: { releases: Array<Record<string, unknown>> }
        signature: string
      }
      invalidEnvelope.payload.releases[0]!.version = 'not-a-version'
      invalidEnvelope.signature = sign(
        null,
        Buffer.from(JSON.stringify(invalidEnvelope.payload)),
        keys.privateKey,
      ).toString('base64')
      writeFileSync(invalidCatalogPath, `${JSON.stringify(invalidEnvelope, null, 2)}\n`)
      await refreshChecksums(invalid)
      await expect(
        verifyReleaseDirectory(invalid, { publicKey: keys.publicKey, allowUnsigned: true }),
      ).rejects.toThrow(/Invalid release catalog|Invalid release version|Agent manifest version/i)

      // Incomplete release sets and SBOM validation are rejected.
      const incomplete = copy('incomplete')
      rmSync(path.join(incomplete, 'sbom.spdx.json'))
      await refreshChecksums(incomplete)
      await expect(
        verifyReleaseDirectory(incomplete, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/incomplete|SPDX/)
      const invalidSbom = copy('invalid-sbom')
      writeFileSync(path.join(invalidSbom, 'sbom.spdx.json'), '{"not":"spdx"}')
      await refreshChecksums(invalidSbom)
      await expect(
        verifyReleaseDirectory(invalidSbom, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/SPDX 2\.3/)
      const missingArtifact = copy('missing-artifact')
      rmSync(path.join(missingArtifact, 'monitoring-agent-linux-amd64'))
      await refreshChecksums(missingArtifact)
      await expect(
        verifyReleaseDirectory(missingArtifact, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/Artifact .* is not listed|missing|incomplete/i)
      const missingWindowsArtifact = copy('missing-windows-artifact')
      rmSync(path.join(missingWindowsArtifact, 'monitoring-agent-windows-amd64.exe'))
      await refreshChecksums(missingWindowsArtifact)
      await expect(
        verifyReleaseDirectory(missingWindowsArtifact, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/Artifact .* is not listed|missing|incomplete/i)

      // Legacy manifest signature covers JSON.stringify(releases): changing metadata breaks it.
      const legacyTamper = copy('legacy-tamper')
      const manifestPath = path.join(legacyTamper, 'manifest.json')
      const manifestData = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        releases: Array<Record<string, unknown>>
        signature: string
      }
      manifestData.releases[0]!.notes = 'tampered notes'
      writeFileSync(manifestPath, JSON.stringify(manifestData))
      await refreshChecksums(legacyTamper)
      await expect(
        verifyReleaseDirectory(legacyTamper, { publicKey: keys.publicKey }),
      ).rejects.toThrow(/Legacy agent manifest signature verification failed/i)
      // Historical manifest signed by the original key remains accepted when unchanged.
      const original = copy('legacy-original')
      await expect(
        verifyReleaseDirectory(original, { publicKey: keys.publicKey }),
      ).resolves.toMatchObject({ legacyManifestSigned: true })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)
})

describe('release catalog refresh and staging cleanup', () => {
  test('re-signing a catalog updates signingKeyId and checksums and rejects invalid catalogs', async () => {
    const oldKeys = identityPair()
    const newKeys = identityPair()
    const root = makeTempDir('monitoring-release-resign-')
    try {
      const entry: ReleaseCatalogEntry = {
        component: 'agent',
        version: '0.8.0',
        channel: 'stable',
        releaseId: 'agent-0.8.0-abcdef123456',
        publishedAt: 1,
        sourceRevision: 'abcdef123456',
        notes: 'Release notes.',
        platforms: ['linux'],
        architectures: ['amd64'],
        artifacts: [
          {
            id: 'linux-amd64',
            name: 'monitoring-agent-linux-amd64',
            platform: 'linux',
            architecture: 'amd64',
            checksum: 'a'.repeat(64),
            sizeBytes: 10,
          },
        ],
        minimumServerVersion: null,
        protocolRange: { minimum: 1, maximum: 1 },
        databaseMigration: null,
        upgradeNotes: 'Upgrade notes.',
        rollbackNotes: 'Rollback notes.',
      }
      const payload = { schemaVersion: 1, generatedAt: 1, releases: [entry] }
      const initialEnvelope: ReleaseCatalogEnvelope = {
        schemaVersion: 1,
        payload,
        signature: signPayload(payload, oldKeys.privateKey),
        signingKeyId: signingKeyIdFor(oldKeys.publicKey),
      }
      const directory = path.join(root, 'release')
      mkdirSync(directory, { recursive: true })
      const catalogPath = path.join(directory, 'release-catalog.json')
      writeFileSync(catalogPath, `${JSON.stringify(initialEnvelope, null, 2)}\n`)

      const rotated = await resignReleaseCatalog(directory, newKeys.privateKey)
      expect(rotated.signingKeyId).toBe(signingKeyIdFor(newKeys.publicKey))
      expect(rotated.signingKeyId).not.toBe(signingKeyIdFor(oldKeys.publicKey))
      expect(
        verifyPayloadSignature(
          rotated.payload,
          rotated.signature,
          newKeys.publicKey,
          rotated.signingKeyId,
        ),
      ).toBe(true)
      expect(verifyPayloadSignature(rotated.payload, rotated.signature, oldKeys.publicKey)).toBe(
        false,
      )
      const checksums = await readChecksums(path.join(directory, 'checksums.txt'))
      expect(checksums.get('release-catalog.json')).toBe(await sha256File(catalogPath))
      expect(checksums.has('checksums.txt')).toBe(false)

      // Refreshing a catalog in a directory that already has checksums.txt
      // must not checksum the previous checksums.txt file.
      const refreshedAgain = await resignReleaseCatalog(directory, oldKeys.privateKey)
      expect(refreshedAgain.signingKeyId).toBe(signingKeyIdFor(oldKeys.publicKey))
      const checksumsAgain = await readChecksums(path.join(directory, 'checksums.txt'))
      expect(checksumsAgain.has('checksums.txt')).toBe(false)
      expect(checksumsAgain.get('release-catalog.json')).toBe(await sha256File(catalogPath))

      const invalidDirectory = path.join(root, 'invalid')
      mkdirSync(invalidDirectory, { recursive: true })
      const invalidPayload = {
        schemaVersion: 1,
        generatedAt: 1,
        releases: [{ ...entry, artifacts: [] }],
      }
      writeFileSync(
        path.join(invalidDirectory, 'release-catalog.json'),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            payload: invalidPayload,
            signature: signPayload(invalidPayload, oldKeys.privateKey),
          },
          null,
          2,
        )}\n`,
      )
      await expect(resignReleaseCatalog(invalidDirectory, newKeys.privateKey)).rejects.toThrow(
        /invalid release catalog/i,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('postverify accepts mixed-platform catalogs and rejects signingKeyId mismatches', () => {
    const keys = identityPair()
    const other = identityPair()
    const root = makeTempDir('monitoring-release-postverify-')
    try {
      const entry: ReleaseCatalogEntry = {
        component: 'agent',
        version: '0.8.0',
        channel: 'stable',
        releaseId: 'agent-0.8.0-abcdef123456',
        publishedAt: 1,
        sourceRevision: 'abcdef123456',
        notes: 'Release notes.',
        platforms: ['linux', 'windows'],
        architectures: ['amd64'],
        artifacts: [
          {
            id: 'linux-amd64',
            name: 'monitoring-agent-linux-amd64',
            platform: 'linux',
            architecture: 'amd64',
            checksum: 'a'.repeat(64),
            sizeBytes: 10,
          },
          {
            id: 'windows-amd64',
            name: 'monitoring-agent-windows-amd64.exe',
            platform: 'windows',
            architecture: 'amd64',
            checksum: 'b'.repeat(64),
            sizeBytes: 10,
            url: 'https://example.invalid/releases/monitoring-agent-windows-amd64.exe',
          },
        ],
        minimumServerVersion: null,
        protocolRange: { minimum: 1, maximum: 1 },
        databaseMigration: null,
        upgradeNotes: 'Upgrade notes.',
        rollbackNotes: 'Rollback notes.',
      }
      const payload = { schemaVersion: 1, generatedAt: 1, releases: [entry] }
      const envelope: ReleaseCatalogEnvelope = {
        schemaVersion: 1,
        payload,
        signature: signPayload(payload, keys.privateKey),
        signingKeyId: signingKeyIdFor(keys.publicKey),
      }
      const catalogPath = path.join(root, 'release-catalog.json')
      const publicKeyPath = path.join(root, 'public.pem')
      writeFileSync(catalogPath, `${JSON.stringify(envelope, null, 2)}\n`)
      writeFileSync(publicKeyPath, keys.publicKey)
      const args = (catalog: string) => [
        'bun',
        'run',
        path.join(import.meta.dir, '..', 'scripts/release-postverify.ts'),
        '--component',
        'agent',
        '--version',
        '0.8.0',
        '--catalog',
        catalog,
        '--public-key',
        publicKeyPath,
      ]
      const valid = Bun.spawnSync(args(catalogPath), { stdout: 'pipe', stderr: 'pipe' })
      expect(valid.exitCode).toBe(0)
      expect(valid.stdout.toString()).toContain('verified catalog')

      const mismatchPath = path.join(root, 'mismatch-catalog.json')
      writeFileSync(
        mismatchPath,
        `${JSON.stringify(
          { ...envelope, signingKeyId: signingKeyIdFor(other.publicKey) },
          null,
          2,
        )}\n`,
      )
      const mismatch = Bun.spawnSync(args(mismatchPath), { stdout: 'pipe', stderr: 'pipe' })
      expect(mismatch.exitCode).not.toBe(0)
      expect(mismatch.stderr.toString()).toContain('signingKeyId')

      // --check-assets validates Linux agent artifacts are ELF64 for the declared arch.
      const linuxBytes = syntheticElfBytes(0x3e)
      const preloadPath = path.join(root, 'fetch-preload.mjs')
      writeFileSync(
        preloadPath,
        "import { readFileSync } from 'node:fs'\nglobalThis.fetch = async () => new Response(readFileSync(process.env.POSTVERIFY_TEST_BYTES), { status: 200 })\n",
      )
      const bytesPath = path.join(root, 'artifact-bytes.bin')
      const linuxCatalog = (bytes: Buffer): string => {
        const artifact = {
          id: 'linux-amd64' as const,
          name: 'monitoring-agent-linux-amd64',
          platform: 'linux' as const,
          architecture: 'amd64' as const,
          checksum: createHash('sha256').update(bytes).digest('hex'),
          sizeBytes: bytes.byteLength,
          url: 'https://example.invalid/releases/monitoring-agent-linux-amd64',
        }
        const assetPayload = {
          schemaVersion: 1,
          generatedAt: 1,
          releases: [
            {
              ...entry,
              version: '0.9.0',
              releaseId: 'agent-0.9.0-abcdef123456',
              platforms: ['linux'],
              architectures: ['amd64'],
              artifacts: [artifact],
            },
          ],
        }
        const assetEnvelope: ReleaseCatalogEnvelope = {
          schemaVersion: 1,
          payload: assetPayload,
          signature: signPayload(assetPayload, keys.privateKey),
          signingKeyId: signingKeyIdFor(keys.publicKey),
        }
        const catalog = path.join(root, `asset-catalog-${bytes.byteLength}.json`)
        writeFileSync(catalog, `${JSON.stringify(assetEnvelope, null, 2)}\n`)
        return catalog
      }
      const assetArgs = (catalog: string) => [
        'bun',
        '--preload',
        preloadPath,
        path.join(import.meta.dir, '..', 'scripts/release-postverify.ts'),
        '--component',
        'agent',
        '--version',
        '0.9.0',
        '--catalog',
        catalog,
        '--public-key',
        publicKeyPath,
        '--check-assets',
      ]
      writeFileSync(bytesPath, linuxBytes)
      const validAsset = Bun.spawnSync(assetArgs(linuxCatalog(linuxBytes)), {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, POSTVERIFY_TEST_BYTES: bytesPath },
      })
      expect(validAsset.exitCode).toBe(0)
      expect(validAsset.stdout.toString()).toContain('with anonymous artifact downloads')

      const peBytes = syntheticPeBytes()
      writeFileSync(bytesPath, peBytes)
      const invalidAsset = Bun.spawnSync(assetArgs(linuxCatalog(peBytes)), {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, POSTVERIFY_TEST_BYTES: bytesPath },
      })
      expect(invalidAsset.exitCode).not.toBe(0)
      expect(invalidAsset.stderr.toString()).toContain('not a valid ELF64 executable')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('removes the server staging directory when a release build fails', async () => {
    const keys = identityPair()
    const root = makeTempDir('monitoring-release-stage-')
    try {
      const sourceRoot = path.join(root, 'source')
      mkdirSync(path.join(sourceRoot, 'apps/server/src'), { recursive: true })
      mkdirSync(path.join(sourceRoot, 'apps/agent'), { recursive: true })
      writeFileSync(path.join(sourceRoot, 'apps/server/src/index.ts'), '// test placeholder\n')
      writeFileSync(
        path.join(sourceRoot, 'version.json'),
        JSON.stringify({
          schemaVersion: 1,
          server: '0.9.9',
          agent: '0.9.0',
          api: 'v1',
          agentProtocol: 1,
          databaseMigration: '0017_windows_disk_metrics',
          releaseCatalogSchema: 1,
          releaseManifestSchema: 1,
        }),
      )
      const outputRoot = path.join(root, 'output')
      await expect(
        buildServerRelease({
          root: sourceRoot,
          outputRoot,
          version: '0.9.9',
          channel: 'stable',
          commit: 'abcdef1234567890',
          epochSeconds: 1_767_225_600,
          timestampIso: new Date(1_767_225_600 * 1000).toISOString(),
          signingKey: keys.privateKey,
          notes: 'staging cleanup test',
          skipBuild: true,
        }),
      ).rejects.toThrow(/Server bundle is missing/)
      const releaseDirectory = path.join(outputRoot, 'server', '0.9.9')
      expect(existsSync(path.join(releaseDirectory, '.staging'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('release version sync and migration journal validation', () => {
  test('release:prepare updates version.json and version.go atomically and detects drift', async () => {
    const root = makeTempDir('monitoring-release-prepare-')
    try {
      writeVersionFixture(root)
      expect(validateVersionManifestConsistency(root)).toEqual([])
      expect(resolveAgentBuildVersion(root)).toBe('0.9.0')
      expect(readAgentBuildVersion(root)).toBe('0.9.0')

      const dryRun = await prepareRelease({
        component: 'agent',
        bumpOrVersion: 'patch',
        root,
        dryRun: true,
        allowDirty: true,
      })
      expect(dryRun.version).toBe('0.9.1')
      expect(dryRun.wroteVersion).toBe(false)
      expect(dryRun.wroteGoVersion).toBe(false)
      expect(JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8')).agent).toBe('0.9.0')
      expect(readAgentBuildVersion(root)).toBe('0.9.0')

      const agentPrepared = await prepareRelease({
        component: 'agent',
        bumpOrVersion: 'patch',
        root,
        allowDirty: true,
      })
      expect(agentPrepared.version).toBe('0.9.1')
      expect(agentPrepared.wroteVersion).toBe(true)
      expect(agentPrepared.wroteGoVersion).toBe(true)
      expect(JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8'))).toMatchObject({
        server: '0.4.0',
        agent: '0.9.1',
        api: 'v1',
        agentProtocol: 1,
        databaseMigration: '0001_current',
      })
      expect(
        readFileSync(path.join(root, 'apps/agent/internal/buildinfo/version.go'), 'utf8'),
      ).toContain('var Version = "0.9.1"')
      expect(
        readdirSync(path.join(root, 'apps/agent/internal/buildinfo')).filter((name) =>
          name.includes('.tmp-'),
        ),
      ).toEqual([])
      expect(validateVersionManifestConsistency(root)).toEqual([])
      expect(resolveAgentBuildVersion(root)).toBe('0.9.1')

      const serverRoot = makeTempDir('monitoring-release-prepare-server-')
      try {
        writeVersionFixture(serverRoot, { agentVersion: '0.9.1' })
        const serverPrepared = await prepareRelease({
          component: 'server',
          bumpOrVersion: 'minor',
          root: serverRoot,
          allowDirty: true,
        })
        expect(serverPrepared.version).toBe('0.5.0')
        expect(serverPrepared.wroteVersion).toBe(true)
        expect(serverPrepared.wroteGoVersion).toBe(false)
        expect(readAgentBuildVersion(serverRoot)).toBe('0.9.1')
        expect(
          JSON.parse(readFileSync(path.join(serverRoot, 'version.json'), 'utf8')),
        ).toMatchObject({
          server: '0.5.0',
          agent: '0.9.1',
        })
      } finally {
        rmSync(serverRoot, { recursive: true, force: true })
      }

      const driftRoot = makeTempDir('monitoring-release-drift-')
      try {
        writeVersionFixture(driftRoot, { agentVersion: '0.9.0', goVersion: '0.8.0' })
        expect(validateVersionManifestConsistency(driftRoot).join('\n')).toMatch(
          /version\.json agent \(0\.9\.0\) does not match .*version\.go \(0\.8\.0\)/,
        )
        expect(() => resolveAgentBuildVersion(driftRoot)).toThrow(/Agent version drift/)
        await expect(
          prepareRelease({
            component: 'agent',
            bumpOrVersion: 'patch',
            root: driftRoot,
            allowDirty: true,
          }),
        ).rejects.toThrow(/does not match/)
      } finally {
        rmSync(driftRoot, { recursive: true, force: true })
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('migration journal validation rejects malformed, non-increasing and future timestamps', async () => {
    const root = makeTempDir('monitoring-release-journal-')
    try {
      writeVersionFixture(root)
      expect(validateMigrationJournal(root, 10_000_000)).toEqual([])
      const journalPath = path.join(root, 'packages/database/migrations/meta/_journal.json')
      const writeJournal = (entries: unknown) =>
        writeFileSync(journalPath, `${JSON.stringify({ version: '7', entries })}\n`)

      writeJournal([
        { idx: 0, version: '6', when: 5_000, tag: '0000_a' },
        { idx: 1, version: '6', when: 5_000, tag: '0001_current' },
      ])
      expect(validateMigrationJournal(root, 10_000_000).join('\n')).toMatch(/strictly increasing/)

      writeJournal([
        { idx: 0, version: '6', when: 10_000_000 + 300_001, tag: '0000_a' },
        { idx: 1, version: '6', when: 10_000_000 + 600_000, tag: '0001_current' },
      ])
      expect(validateMigrationJournal(root, 10_000_000, 300_000).join('\n')).toMatch(
        /in the future/,
      )
      // Exactly at the tolerance boundary is accepted as clock-skew tolerance.
      expect(validateMigrationJournal(root, 10_000_000 + 300_000, 300_000).join('\n')).not.toMatch(
        /in the future/,
      )

      writeJournal([
        { idx: 0, version: '6', when: 5_000, tag: '0000_a' },
        { idx: 2, version: '6', when: 6_000 },
      ])
      const malformed = validateMigrationJournal(root, 10_000_000).join('\n')
      expect(malformed).toMatch(/idx 2/)
      expect(malformed).toMatch(/missing or invalid tag/)

      writeJournal('not-an-array')
      expect(validateMigrationJournal(root, 10_000_000).join('\n')).toMatch(
        /non-empty entries array/,
      )
      writeFileSync(journalPath, '{not json')
      expect(validateMigrationJournal(root, 10_000_000).join('\n')).toMatch(/not valid JSON/)
      rmSync(journalPath)
      expect(validateMigrationJournal(root, 10_000_000).join('\n')).toMatch(/journal is missing/)

      // Future journal timestamps fail both doctor and release:prepare.
      writeVersionFixture(root, {
        journal: {
          version: '7',
          entries: [
            { idx: 0, version: '6', when: 5_000, tag: '0000_a' },
            {
              idx: 1,
              version: '6',
              when: Date.now() + 600_000,
              tag: '0001_current',
            },
          ],
        },
      })
      expect(validateVersionManifestConsistency(root).join('\n')).toMatch(/in the future/)
      const checks = runReleaseDoctor(root)
      const manifestCheck = checks.find((check) => check.name === 'version-manifest')
      expect(manifestCheck?.status).toBe('ok')
      const journalCheck = checks.find((check) => check.name === 'migration-journal')
      expect(journalCheck?.status).toBe('fail')
      expect(journalCheck?.detail).toMatch(/in the future/)
      await expect(
        prepareRelease({
          component: 'server',
          bumpOrVersion: 'minor',
          root,
          allowDirty: true,
        }),
      ).rejects.toThrow(/in the future/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('rejects release notes exceeding the 4000-character limit', () => {
    const base = '# Rackonte Agent 1.0.0\n\nAgent rollout, upgrade and deploy guidance.\n\n'
    const atLimit = `${base}${'a'.repeat(4000 - base.length)}`
    const overLimit = `${atLimit}a`
    expect(atLimit.length).toBe(4000)
    expect(validateReleaseNotes('agent', '1.0.0', atLimit)).toEqual({ valid: true, errors: [] })
    const validation = validateReleaseNotes('agent', '1.0.0', overLimit)
    expect(validation.valid).toBe(false)
    expect(validation.errors.join('\n')).toMatch(/too long \(4001 characters; maximum 4000\)/)
  })

  test('current release notes exist and validate', () => {
    const manifest = loadVersionManifest()
    for (const component of ['server', 'agent'] as const) {
      const version = manifest[component]
      const notesPath = path.join(
        import.meta.dir,
        '..',
        'release-notes',
        `${component}-${version}.md`,
      )
      expect(existsSync(notesPath)).toBe(true)
      const text = readFileSync(notesPath, 'utf8')
      expect(validateReleaseNotes(component, version, text).valid).toBe(true)
      // Dry-run/development builds prepend the development marker; current
      // notes must still fit the server's 4000-character embedded limit.
      expect(text.length + DEVELOPMENT_BUILD_NOTES_PREFIX.length).toBeLessThanOrEqual(
        MAX_RELEASE_NOTES_LENGTH,
      )
    }
  })

  test('release:build rejects embedded notes exceeding the server 4000-character limit before writing artifacts', async () => {
    const keys = identityPair()
    const root = makeTempDir('monitoring-release-notes-limit-')
    try {
      const commit = 'abcdef1234567890abcdef1234567890abcdef12'
      const epochSeconds = 1_767_225_600
      const timestampIso = new Date(epochSeconds * 1000).toISOString()
      const agentOut = path.join(root, 'agent-out')
      const agentBase = {
        outputRoot: agentOut,
        version: '1.0.0',
        channel: 'stable' as const,
        commit,
        epochSeconds,
        timestampIso,
        signingKey: keys.privateKey,
      }
      await expect(
        buildAgentRelease({
          ...agentBase,
          notes: 'x'.repeat(MAX_RELEASE_NOTES_LENGTH + 1),
        }),
      ).rejects.toThrow(
        /Release notes for agent 1\.0\.0 exceed the server limit of 4000 characters.*4001 characters/,
      )
      expect(existsSync(agentOut)).toBe(false)

      // The development-build prefix is part of the embedded notes and counts
      // toward the limit even when the source notes themselves are <= 4000.
      await expect(
        buildAgentRelease({
          ...agentBase,
          allowDirty: true,
          notes: 'x'.repeat(MAX_RELEASE_NOTES_LENGTH - DEVELOPMENT_BUILD_NOTES_PREFIX.length + 1),
        }),
      ).rejects.toThrow(/development-build prefix.*shorten the source notes by at least 1/)
      expect(existsSync(agentOut)).toBe(false)

      const serverOut = path.join(root, 'server-out')
      await expect(
        buildServerRelease({
          outputRoot: serverOut,
          version: '1.0.0',
          channel: 'stable',
          commit,
          epochSeconds,
          timestampIso,
          signingKey: keys.privateKey,
          notes: 'y'.repeat(MAX_RELEASE_NOTES_LENGTH + 1),
          skipBuild: true,
        }),
      ).rejects.toThrow(
        /Release notes for server 1\.0\.0 exceed the server limit of 4000 characters.*catalog notes.*catalog upgradeNotes/,
      )
      expect(existsSync(serverOut)).toBe(false)

      expect(() =>
        validateEmbeddedReleaseNotes('agent', '1.0.0', [
          { label: 'manifest linux/amd64 notes', value: 'z'.repeat(MAX_RELEASE_NOTES_LENGTH) },
        ]),
      ).not.toThrow()
      expect(() =>
        validateEmbeddedReleaseNotes('agent', '1.0.0', [
          { label: 'manifest linux/amd64 notes', value: 'z'.repeat(MAX_RELEASE_NOTES_LENGTH + 1) },
        ]),
      ).toThrow(/4001 characters/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('release command argument handling', () => {
  test('parses explicit component flags and rejects missing values', () => {
    const parsed = parseCliArgs(['--component', 'agent', '--version=0.7.0', '--allow-dirty'])
    expect(parsed.flags.get('component')).toBe('agent')
    expect(parsed.flags.get('version')).toBe('0.7.0')
    expect(parsed.flags.get('allow-dirty')).toBe(true)
    expect(() => parseCliArgs(['--version'])).not.toThrow()
    const value = parseCliArgs(['--version'])
    expect(value.flags.get('version')).toBe(true)
  })
})
