import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import type {
  ReleaseCatalogEntry,
  ReleaseCatalogEnvelope,
  ReleaseCatalogPayload,
} from '../../packages/shared/src/releases.ts'
import { RELEASE_CATALOG_SCHEMA_VERSION } from '../../packages/shared/src/releases.ts'

export interface TestSigningIdentity {
  privateKey: string
  publicKey: string
}

export function createTestSigningIdentity(): TestSigningIdentity {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

export function signCatalogPayload(
  payload: ReleaseCatalogPayload,
  privateKey: string,
  signingKeyId = 'test-ed25519',
): ReleaseCatalogEnvelope {
  return {
    schemaVersion: RELEASE_CATALOG_SCHEMA_VERSION,
    payload,
    signature: sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64'),
    signingKeyId,
  }
}

export type ArtifactBehavior =
  'ok' | 'missing' | 'tampered' | 'wrong-size' | 'interrupted' | 'unavailable' | 'slow'

export class MockReleaseRepository {
  private catalog: ReleaseCatalogEnvelope
  private catalogVersion = 1
  private readonly artifacts = new Map<string, Buffer>()
  private readonly behaviors = new Map<string, ArtifactBehavior>()
  catalogBehavior: 'ok' | 'unavailable' | 'invalid-json' | 'tampered-signature' = 'ok'
  readonly requests: Array<{ path: string; ifNoneMatch: string | null }> = []
  server: ReturnType<typeof Bun.serve> | null = null
  url = ''

  constructor(
    catalog: ReleaseCatalogEnvelope,
    artifacts: Record<string, Buffer> = {},
    privateKey?: string,
  ) {
    this.catalog = catalog
    this.privateKey = privateKey
    for (const [name, bytes] of Object.entries(artifacts)) this.artifacts.set(name, bytes)
  }

  private readonly privateKey?: string

  static create(options: {
    privateKey: string
    releases: ReleaseCatalogEntry[]
    artifacts?: Record<string, Buffer>
    generatedAt?: number
  }): MockReleaseRepository {
    const payload: ReleaseCatalogPayload = {
      schemaVersion: RELEASE_CATALOG_SCHEMA_VERSION,
      generatedAt: options.generatedAt ?? Date.now(),
      releases: options.releases,
    }
    return new MockReleaseRepository(
      signCatalogPayload(payload, options.privateKey),
      options.artifacts,
      options.privateKey,
    )
  }

  updateCatalog(releases: ReleaseCatalogEntry[], generatedAt = Date.now()): void {
    const payload: ReleaseCatalogPayload = {
      schemaVersion: RELEASE_CATALOG_SCHEMA_VERSION,
      generatedAt,
      releases,
    }
    this.catalog = this.privateKey
      ? signCatalogPayload(payload, this.privateKey)
      : { ...this.catalog, payload }
    this.catalogVersion += 1
  }

  corruptSignature(): void {
    this.catalog = {
      ...this.catalog,
      signature: Buffer.from('invalid-signature').toString('base64'),
    }
    this.catalogVersion += 1
  }

  setArtifact(name: string, bytes: Buffer): void {
    this.artifacts.set(name, bytes)
  }

  setBehavior(name: string, behavior: ArtifactBehavior): void {
    this.behaviors.set(name, behavior)
  }

  artifactUrl(name: string): string {
    return `${this.url}artifacts/${name}`
  }

  catalogUrl(): string {
    return `${this.url}catalog.json`
  }

  async start(): Promise<void> {
    const repo = this
    this.server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        repo.requests.push({
          path: url.pathname,
          ifNoneMatch: request.headers.get('if-none-match'),
        })
        if (url.pathname === '/catalog.json') {
          if (repo.catalogBehavior === 'unavailable') {
            return new Response('provider unavailable', { status: 503 })
          }
          if (repo.catalogBehavior === 'invalid-json') {
            return new Response('{invalid', { headers: { 'content-type': 'application/json' } })
          }
          const etag = `"catalog-v${repo.catalogVersion}"`
          if (request.headers.get('if-none-match') === etag) {
            return new Response(null, { status: 304, headers: { etag } })
          }
          const body =
            repo.catalogBehavior === 'tampered-signature'
              ? {
                  ...repo.catalog,
                  signature: Buffer.from('wrong-key-signature').toString('base64'),
                }
              : repo.catalog
          return Response.json(body, {
            headers: { etag, 'last-modified': new Date(0).toUTCString() },
          })
        }
        if (
          url.pathname.startsWith('/artifacts/') ||
          repo.artifacts.has(decodeURIComponent(url.pathname.slice(1)))
        ) {
          const name = url.pathname.startsWith('/artifacts/')
            ? decodeURIComponent(url.pathname.slice('/artifacts/'.length))
            : decodeURIComponent(url.pathname.slice(1))
          const behavior = repo.behaviors.get(name) ?? 'ok'
          if (behavior === 'missing') return new Response('not found', { status: 404 })
          if (behavior === 'unavailable') return new Response('unavailable', { status: 503 })
          const bytes = repo.artifacts.get(name)
          if (!bytes) return new Response('not found', { status: 404 })
          if (behavior === 'tampered') {
            const copy = Buffer.from(bytes)
            copy[0] = copy[0] === 0 ? 1 : 0
            return new Response(copy)
          }
          if (behavior === 'wrong-size') {
            return new Response(Buffer.concat([bytes, Buffer.from('extra')]))
          }
          if (behavior === 'interrupted') {
            let sent = false
            const stream = new ReadableStream<Uint8Array>({
              async pull(controller) {
                await Bun.sleep(10)
                if (!sent) {
                  sent = true
                  controller.enqueue(
                    bytes.subarray(0, Math.max(1, Math.floor(bytes.byteLength / 2))),
                  )
                  return
                }
                controller.close()
              },
            })
            return new Response(stream)
          }
          if (behavior === 'slow') {
            let offset = 0
            const stream = new ReadableStream<Uint8Array>({
              async pull(controller) {
                await Bun.sleep(60)
                if (offset >= bytes.byteLength) {
                  controller.close()
                  return
                }
                const next = bytes.subarray(offset, Math.min(bytes.byteLength, offset + 1024))
                offset += next.byteLength
                controller.enqueue(next)
              },
            })
            return new Response(stream)
          }
          return new Response(bytes, {
            headers: { 'content-length': String(bytes.byteLength) },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    this.url = `http://127.0.0.1:${this.server.port}/`
  }

  stop(): void {
    this.server?.stop(true)
    this.server = null
  }
}

export function makeAgentEntry(input: {
  version: string
  channel: 'stable' | 'beta' | 'legacy'
  architecture?: 'amd64' | 'arm64' | Array<'amd64' | 'arm64'>
  artifacts: Record<'amd64' | 'arm64', Buffer>
  baseUrl?: string
  notes?: string
  minimumServerVersion?: string | null
  protocolRange?: { minimum: number; maximum: number } | null
}): ReleaseCatalogEntry {
  const architectures = Array.isArray(input.architecture)
    ? input.architecture
    : input.architecture
      ? [input.architecture]
      : (['amd64', 'arm64'] as const)
  return {
    component: 'agent',
    version: input.version,
    channel: input.channel,
    releaseId: `agent-${input.version}-test`,
    publishedAt: Date.parse('2026-01-01T00:00:00.000Z'),
    sourceRevision: 'abcdef1234567890',
    notes: input.notes ?? `Synthetic agent ${input.version}`,
    platforms: ['linux'],
    architectures: [...architectures],
    artifacts: architectures.map((architecture) => {
      const name = `monitoring-agent-${input.version}-linux-${architecture}`
      const bytes = input.artifacts[architecture]
      return {
        id: `${name}-${architecture}`,
        name,
        platform: 'linux' as const,
        architecture,
        checksum: createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: bytes.byteLength,
        ...(input.baseUrl ? { url: `${input.baseUrl}artifacts/${name}` } : {}),
      }
    }),
    minimumServerVersion: input.minimumServerVersion ?? null,
    protocolRange: input.protocolRange ?? { minimum: 1, maximum: 1 },
    databaseMigration: null,
    upgradeNotes: input.notes ?? null,
    rollbackNotes: 'Rollback to a previously verified cached agent release.',
  }
}

export function makeServerEntry(input: {
  version: string
  channel: 'stable' | 'beta' | 'legacy'
  artifacts: Record<'amd64' | 'arm64', Buffer>
  baseUrl?: string
  databaseMigration?: string | null
  minimumServerVersion?: string | null
}): ReleaseCatalogEntry {
  return {
    component: 'server',
    version: input.version,
    channel: input.channel,
    releaseId: `server-${input.version}-test`,
    publishedAt: Date.parse('2026-01-01T00:00:00.000Z'),
    sourceRevision: 'abcdef1234567890',
    notes: `Synthetic server ${input.version}`,
    platforms: ['linux'],
    architectures: ['amd64', 'arm64'],
    artifacts: (['amd64', 'arm64'] as const).map((architecture) => {
      const name = `monitoring-server-${input.version}-linux-${architecture}.tar.gz`
      const bytes = input.artifacts[architecture]
      return {
        id: `${name}-${architecture}`,
        name,
        platform: 'linux' as const,
        architecture,
        checksum: createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: bytes.byteLength,
        ...(input.baseUrl ? { url: `${input.baseUrl}artifacts/${name}` } : {}),
      }
    }),
    minimumServerVersion: input.minimumServerVersion ?? input.version,
    protocolRange: null,
    databaseMigration: input.databaseMigration ?? '0012_provisioning_keys',
    upgradeNotes: 'Back up the database before upgrading.',
    rollbackNotes: 'Restore the pre-upgrade backup before rolling back.',
  }
}
