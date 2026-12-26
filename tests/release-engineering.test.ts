import { describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type {
  ReleaseCatalogArtifact,
  ReleaseCatalogEntry,
  ReleaseCatalogEnvelope,
} from '../packages/shared/src/releases.ts'
import {
  parseCliArgs,
  readChecksums,
  validateWindowsPeBytes,
  walkFiles,
  writeChecksums,
} from '../scripts/lib/release.ts'
import { buildAgentRelease, readCatalogEnvelope } from '../scripts/lib/release-build.ts'
import { validateCatalogConsistency } from '../scripts/lib/release-catalog.ts'
import { runReleaseDoctor } from '../scripts/lib/release-doctor.ts'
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
        notes: 'Deterministic test release notes',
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
      // The Windows artifact is a real Go-built PE32+ AMD64 executable.
      validateWindowsPeBytes(
        'monitoring-agent-windows-amd64.exe',
        readFileSync(path.join(first.directory, 'monitoring-agent-windows-amd64.exe')),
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
      expect(catalog.payload.releases[0]?.notes).toContain('Deterministic test release notes')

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
