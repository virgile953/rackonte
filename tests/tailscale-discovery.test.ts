import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createApp } from '../apps/server/src/app.ts'
import type { Auth } from '../apps/server/src/auth/config.ts'
import { createLogger } from '../apps/server/src/logger.ts'
import {
  parseTailscaleStatus,
  TailscaleDiscovery,
} from '../apps/server/src/services/provisioning/tailscale.ts'
import { provisioningKeys } from '../packages/database/src/index.ts'
import { createTestContext } from './helpers.ts'

const sampleStatus = JSON.stringify({
  BackendState: 'Running',
  Self: {
    HostName: 'server',
    DNSName: 'server.tail5fdf84.ts.net.',
    TailscaleIPs: ['100.64.0.1'],
    Online: true,
  },
  Peer: {
    node1: {
      HostName: 'omarchy',
      DNSName: 'omarchy.tail5fdf84.ts.net.',
      TailscaleIPs: ['100.101.102.103', 'fd7a:115c:a1e0::1'],
      Online: true,
    },
    node2: {
      HostName: 'offline-box',
      DNSName: 'Offline-Box.tail5fdf84.ts.net.',
      TailscaleIPs: ['100.64.0.2'],
      Online: false,
    },
    node3: {
      HostName: 'bad_name',
      DNSName: 'bad_name.tail5fdf84.ts.net.',
      TailscaleIPs: ['not-an-ip', 'fd7a:115c:a1e0::3'],
      Online: true,
    },
    node4: {
      HostName: 'ip-only',
      DNSName: '',
      TailscaleIPs: ['100.64.0.4'],
      Online: true,
    },
  },
})

function fakeAuth(role: 'admin'): Auth {
  return {
    api: {
      getSession: async () => ({
        user: {
          id: 'user-admin',
          name: 'admin',
          email: 'admin@example.com',
          role,
          twoFactorEnabled: true,
        },
        session: {
          id: 'session-admin',
          userId: 'user-admin',
          createdAt: new Date(),
          updatedAt: new Date(),
          expiresAt: new Date(Date.now() + 3_600_000),
          token: 'token',
        },
      }),
    },
    handler: async () => new Response(null, { status: 404 }),
  } as unknown as Auth
}

function fakeTailscale() {
  const dir = mkdtempSync(path.join(tmpdir(), 'monitoring-tailscale-fake-'))
  const file = path.join(dir, 'tailscale')
  writeFileSync(
    file,
    `#!/bin/sh\nif [ "$1" = "status" ] && [ "$2" = "--json" ]; then\ncat <<'JSON'\n${sampleStatus}\nJSON\nelse\n  echo "unexpected args: $*" >&2\n  exit 2\nfi\n`,
  )
  chmodSync(file, 0o755)
  return { dir, file, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('tailscale provisioning host discovery', () => {
  test('parses peers, normalizes DNS names and skips invalid or self entries', () => {
    const parsed = parseTailscaleStatus(sampleStatus)
    expect(parsed.running).toBe(true)
    expect(parsed.backendState).toBe('Running')
    expect(parsed.peers.map((peer) => peer.value)).toEqual([
      'omarchy.tail5fdf84.ts.net',
      'offline-box.tail5fdf84.ts.net',
      '100.64.0.4',
    ])
    const omarchy = parsed.peers[0]
    expect(omarchy).toMatchObject({
      label: 'omarchy',
      hostName: 'omarchy',
      dnsName: 'omarchy.tail5fdf84.ts.net',
      online: true,
    })
    expect(omarchy?.aliases).toEqual(['omarchy.tail5fdf84.ts.net', 'omarchy', '100.101.102.103'])
    expect(parsed.peers[1]).toMatchObject({ online: false })
    expect(parsed.peers[2]).toMatchObject({
      value: '100.64.0.4',
      label: 'ip-only',
      dnsName: null,
      addresses: ['100.64.0.4'],
    })
    expect(parsed.peers.some((peer) => peer.hostName === 'server')).toBe(false)

    const stopped = parseTailscaleStatus(
      JSON.stringify({ BackendState: 'Stopped', Peer: { node1: {} } }),
    )
    expect(stopped).toEqual({ running: false, backendState: 'Stopped', peers: [] })
    expect(() => parseTailscaleStatus('not-json')).toThrow(/invalid JSON/)
  })

  test('caches status, fails closed when stale and recovers after a successful refresh', async () => {
    let now = 1_000
    let response = {
      code: 0,
      stdout: sampleStatus,
      stderr: '',
      timedOut: false,
    }
    const calls: Array<{ command: string[]; timeoutMs: number }> = []
    const discovery = new TailscaleDiscovery({
      enabled: true,
      bin: '/usr/bin/tailscale',
      logger: createLogger('error'),
      runner: async (command, timeoutMs) => {
        calls.push({ command, timeoutMs })
        return response
      },
      now: () => now,
      ttlMs: 1_000,
      staleMs: 5_000,
      timeoutMs: 1_234,
    })
    expect(discovery.status()).toEqual({
      enabled: true,
      available: false,
      refreshedAt: null,
      error: null,
      stale: false,
      hostCount: 0,
    })
    await discovery.refresh()
    expect(calls).toEqual([
      { command: ['/usr/bin/tailscale', 'status', '--json'], timeoutMs: 1_234 },
    ])
    expect(discovery.status()).toEqual({
      enabled: true,
      available: true,
      refreshedAt: 1_000,
      error: null,
      stale: false,
      hostCount: 3,
    })
    expect(discovery.isAllowedHost('OMARCHY.tail5fdf84.ts.net.')).toBe(true)
    expect(discovery.isAllowedHost('omarchy')).toBe(true)
    expect(discovery.isAllowedHost('100.101.102.103')).toBe(true)
    expect(discovery.isAllowedHost('server.tail5fdf84.ts.net')).toBe(false)
    expect(discovery.listPeers()).toHaveLength(3)

    now = 1_500
    await discovery.refresh()
    expect(calls).toHaveLength(1)

    now = 2_100
    response = { code: 1, stdout: '', stderr: 'permission denied', timedOut: false }
    await discovery.refresh()
    expect(calls).toHaveLength(2)
    expect(discovery.status()).toMatchObject({
      available: true,
      refreshedAt: 1_000,
      error: 'permission denied',
      stale: false,
      hostCount: 3,
    })
    expect(discovery.isAllowedHost('omarchy.tail5fdf84.ts.net')).toBe(true)

    now = 7_101
    expect(discovery.status()).toMatchObject({
      available: false,
      stale: true,
      error: 'permission denied',
      hostCount: 0,
    })
    expect(discovery.isAllowedHost('omarchy.tail5fdf84.ts.net')).toBe(false)
    expect(discovery.listPeers()).toEqual([])

    response = {
      code: 0,
      stdout: JSON.stringify({ BackendState: 'Stopped', Peer: {} }),
      stderr: '',
      timedOut: false,
    }
    await discovery.refresh(true)
    expect(discovery.status()).toMatchObject({
      available: false,
      refreshedAt: null,
      stale: false,
      hostCount: 0,
    })
    expect(discovery.status().error).toMatch(/Stopped/)
  })

  test('does not run the command while discovery is disabled', async () => {
    let calls = 0
    const discovery = new TailscaleDiscovery({
      enabled: false,
      bin: 'tailscale',
      logger: createLogger('error'),
      runner: async () => {
        calls += 1
        return { code: 0, stdout: sampleStatus, stderr: '', timedOut: false }
      },
    })
    await discovery.refresh(true)
    expect(calls).toBe(0)
    expect(discovery.status()).toMatchObject({ enabled: false, available: false })
    expect(discovery.isAllowedHost('omarchy.tail5fdf84.ts.net')).toBe(false)
  })

  test('allows discovered peers only when enabled and exposes them in provisioning options', async () => {
    const fake = fakeTailscale()
    const context = createTestContext({
      operatingMode: 'provisioning',
      provisioningAllowedHosts: ['static.example.com'],
      provisioningTailscaleDiscovery: true,
      provisioningTailscaleBin: fake.file,
    })
    try {
      const service = context.services.provisioning
      context.services.db.insert(provisioningKeys).values({ name: 'deploy' }).run()
      expect(service.isAllowedHost('omarchy.tail5fdf84.ts.net')).toBe(false)
      await service.refreshDiscoveredHosts(true)
      expect(service.isAllowedHost('omarchy.tail5fdf84.ts.net')).toBe(true)
      expect(service.isAllowedHost('omarchy')).toBe(true)
      expect(service.isAllowedHost('100.101.102.103')).toBe(true)
      expect(service.isAllowedHost('unknown.tail5fdf84.ts.net')).toBe(false)
      expect(() =>
        service.validateTarget({
          displayName: 'omarchy',
          host: 'omarchy.tail5fdf84.ts.net',
          port: 22,
          username: 'deploy',
          credentialRef: 'deploy',
          hostKeyFingerprint: `SHA256:${'a'.repeat(43)}`,
        }),
      ).not.toThrow()

      const app = createApp({
        config: { ...context.services.config, dashboardPublic: true },
        services: context.services,
        auth: fakeAuth('admin'),
        logger: context.services.logger,
      })
      const response = await app.request('/api/v1/provisioning/options')
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        hosts: Array<{
          value: string
          kind: string
          source?: string
          online?: boolean
        }>
        tailscale: {
          enabled: boolean
          available: boolean
          hostCount: number
          error: string | null
        }
      }
      expect(body.hosts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            value: 'static.example.com',
            source: 'allowlist',
          }),
          expect.objectContaining({
            value: 'omarchy.tail5fdf84.ts.net',
            kind: 'tailscale',
            source: 'tailscale',
            online: true,
          }),
          expect.objectContaining({
            value: 'offline-box.tail5fdf84.ts.net',
            source: 'tailscale',
            online: false,
          }),
        ]),
      )
      expect(body.tailscale).toMatchObject({
        enabled: true,
        available: true,
        hostCount: 3,
        error: null,
      })
    } finally {
      context.close()
      fake.cleanup()
    }
  })

  test('keeps the static allowlist behavior when discovery is disabled', async () => {
    const context = createTestContext({
      operatingMode: 'provisioning',
      provisioningAllowedHosts: ['static.example.com'],
      provisioningTailscaleDiscovery: false,
      provisioningTailscaleBin: '/nonexistent/tailscale',
    })
    try {
      const service = context.services.provisioning
      await service.refreshDiscoveredHosts(true)
      expect(service.isAllowedHost('static.example.com')).toBe(true)
      expect(service.isAllowedHost('omarchy.tail5fdf84.ts.net')).toBe(false)
      expect(service.listDiscoveredHosts()).toEqual([])
      expect(service.tailscaleStatus()).toMatchObject({
        enabled: false,
        available: false,
        hostCount: 0,
      })
    } finally {
      context.close()
    }
  })
})
