import { describe, expect, test } from 'bun:test'
import { getServerBuildInfo, loadVersionManifest } from '../apps/server/src/build-info.ts'
import {
  channelAccepts,
  channelForVersion,
  compareSemVer,
  formatReleaseTag,
  parseReleaseTag,
  parseSemVer,
  SemVerError,
} from '../packages/shared/src/semver.ts'

describe('semantic version handling', () => {
  test('orders numeric components correctly', () => {
    expect(compareSemVer('0.9.9', '0.10.0')).toBeLessThan(0)
    expect(compareSemVer('1.0.0-beta.2', '1.0.0-beta.10')).toBeLessThan(0)
    expect(compareSemVer('1.0.0-rc.1', '1.0.0')).toBeLessThan(0)
    expect(compareSemVer('1.0.0', '1.0.1')).toBeLessThan(0)
    expect(compareSemVer('1.0.0', '1.0.0+build.7')).toBe(0)
    expect(compareSemVer('2.0.0-alpha', '1.99.99')).toBeGreaterThan(0)
  })

  test('parses prerelease and build metadata and rejects malformed versions', () => {
    const parsed = parseSemVer('1.2.3-beta.4+sha.abcdef')
    expect(parsed.prerelease).toEqual(['beta', '4'])
    expect(parsed.build).toEqual(['sha', 'abcdef'])
    expect(() => parseSemVer('1.2')).toThrow(SemVerError)
    expect(() => parseSemVer('1.0.0-01')).toThrow(SemVerError)
    expect(() => parseSemVer('latest')).toThrow(SemVerError)
  })

  test('supports independent server and agent release tag conventions', () => {
    expect(formatReleaseTag('server', '0.8.0')).toBe('v0.8.0')
    expect(formatReleaseTag('server', '0.9.0-beta.1')).toBe('v0.9.0-beta.1')
    expect(formatReleaseTag('agent', '0.6.3')).toBe('agent-v0.6.3')
    expect(parseReleaseTag('agent-v0.7.0-beta.1')).toEqual({
      component: 'agent',
      version: '0.7.0-beta.1',
      tag: 'agent-v0.7.0-beta.1',
    })
    expect(parseReleaseTag('v0.8.1')).toEqual({
      component: 'server',
      version: '0.8.1',
      tag: 'v0.8.1',
    })
    expect(() => parseReleaseTag('0.8.0')).toThrow(SemVerError)
  })

  test('selects channels without downgrading prereleases', () => {
    expect(channelForVersion('0.6.3')).toBe('stable')
    expect(channelForVersion('0.7.0-beta.1')).toBe('beta')
    expect(channelForVersion('0.6.0', 'legacy')).toBe('legacy')
    expect(channelAccepts('stable', 'beta')).toBe(false)
    expect(channelAccepts('beta', 'stable')).toBe(true)
    expect(channelAccepts('beta', 'beta')).toBe(true)
    expect(channelAccepts('stable', 'legacy')).toBe(false)
    expect(channelAccepts('legacy', 'legacy')).toBe(true)
    expect(() => channelForVersion('0.6.0', 'nightly')).toThrow(/Unknown release channel/)
  })
})

describe('authoritative version manifest', () => {
  test('exposes independent component versions and release schema versions', () => {
    const manifest = loadVersionManifest()
    expect(manifest.server).toMatch(/^\d+\.\d+\.\d+(?:-|$)/)
    expect(manifest.agent).toMatch(/^\d+\.\d+\.\d+(?:-|$)/)
    expect(manifest.agentProtocol).toBe(1)
    expect(manifest.api).toBe('v1')
    expect(manifest.releaseCatalogSchema).toBe(1)
  })

  test('build info distinguishes development builds from verified releases', () => {
    const info = getServerBuildInfo({ NODE_ENV: 'development' })
    expect(info.channel).toBe('development')
    expect(info.development).toBe(true)
    expect(info.verifiedOfficial).toBe(false)
    expect(info.installationMethod).toBe('development')
    expect(info.agentProtocol.supported).toEqual([1])
    const release = getServerBuildInfo({
      NODE_ENV: 'production',
      MONITORING_VERSION: '0.2.0-beta.1',
      MONITORING_BUILD_COMMIT: 'abcdef123456',
      MONITORING_BUILD_TIMESTAMP: '1700000000000',
      MONITORING_BUILD_CHANNEL: 'beta',
      MONITORING_RELEASE_ID: 'server-0.2.0-beta.1',
      INSTALLATION_METHOD: 'docker-compose',
    })
    expect(release.version).toBe('0.2.0-beta.1')
    expect(release.channel).toBe('beta')
    expect(release.development).toBe(false)
    expect(release.verifiedOfficial).toBe(false)
    expect(release.buildTimestamp).toBe('2023-11-14T22:13:20.000Z')
    expect(release.installationMethod).toBe('docker-compose')
  })
})

describe('native release metadata', () => {
  test('reads version and commit metadata from RELEASE.json without env overrides', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'rackonte-release-meta-'))
    const file = join(dir, 'RELEASE.json')
    try {
      writeFileSync(
        file,
        JSON.stringify({
          schemaVersion: 1,
          component: 'server',
          version: '9.8.7',
          channel: 'stable',
          commit: 'abcdef1234567890',
          buildTimestamp: '2026-12-14T20:44:25.000Z',
          official: false,
        }),
      )
      const info = getServerBuildInfo({
        NODE_ENV: 'production',
        MONITORING_RELEASE_FILE: file,
        INSTALLATION_METHOD: 'native-linux',
      })
      expect(info.version).toBe('9.8.7')
      expect(info.channel).toBe('stable')
      expect(info.development).toBe(false)
      expect(info.gitCommit).toBe('abcdef1234567890')
      expect(info.buildTimestamp).toBe('2026-12-14T20:44:25.000Z')
      expect(info.installationMethod).toBe('native-linux')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
