#!/usr/bin/env bun
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { OFFICIAL_DISTRIBUTION } from '../packages/shared/src/distribution.ts'
import type { ReleaseCatalogEnvelope } from '../packages/shared/src/releases.ts'
import {
  flagString,
  parseCliArgs,
  resolveVerificationPublicKey,
  validateLinuxElfBytes,
  validateWindowsPeBytes,
  verifyPayloadSignature,
} from './lib/release.ts'
import { validateCatalogConsistency } from './lib/release-catalog.ts'

const { flags } = parseCliArgs(process.argv.slice(2))
const component = flagString(flags, 'component')
const version = flagString(flags, 'version')
if (component !== 'server' && component !== 'agent') {
  console.error('release:postverify: --component server|agent is required')
  process.exit(1)
}
if (!version) {
  console.error('release:postverify: --version is required')
  process.exit(1)
}
const catalogUrl = flagString(flags, 'catalog-url') ?? OFFICIAL_DISTRIBUTION.catalogUrl
let rawText: string
if (flagString(flags, 'catalog')) {
  rawText = readFileSync(flagString(flags, 'catalog')!, 'utf8')
} else {
  const response = await fetch(catalogUrl, {
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
    headers: { 'user-agent': 'rackonte-release-postverify' },
  })
  if (!response.ok) throw new Error(`Catalog fetch failed: HTTP ${response.status}`)
  const length = Number(response.headers.get('content-length') ?? '0')
  if (length > 1024 * 1024) throw new Error('Catalog response exceeds size limit')
  rawText = await response.text()
  if (Buffer.byteLength(rawText) > 1024 * 1024)
    throw new Error('Catalog response exceeds size limit')
}
// Trust model: Rackonte authenticates the catalog with an Ed25519 signature
// and each artifact with SHA-256 (plus the legacy manifest for agents).
// No Microsoft Authenticode signature/certificate is claimed for Windows
// .exe artifacts; their downloaded bytes are verified to be PE32+ AMD64.
const envelope = JSON.parse(rawText) as ReleaseCatalogEnvelope
const errors = validateCatalogConsistency(envelope)
if (errors.length) throw new Error(`Catalog validation failed: ${errors.join('; ')}`)
const publicKey = resolveVerificationPublicKey(
  Bun.env,
  flagString(flags, 'public-key') ?? flagString(flags, 'key'),
)
if (!publicKey) throw new Error('No trusted release catalog public key configured')
const valid = await verifyPayloadSignature(envelope.payload, envelope.signature, publicKey)
if (!valid) throw new Error('Catalog signature verification failed')
if (
  envelope.signingKeyId !== undefined &&
  !verifyPayloadSignature(envelope.payload, envelope.signature, publicKey, envelope.signingKeyId)
) {
  throw new Error(
    `Catalog signingKeyId ${String(envelope.signingKeyId)} does not match the verifying trusted public key`,
  )
}
const entry = envelope.payload.releases.find(
  (item) => item.component === component && item.version === version,
)
if (!entry) throw new Error(`Published catalog does not contain ${component}@${version}`)
if (entry.revokedAt) throw new Error(`Published release ${component}@${version} is revoked`)
if (flags.get('check-assets')) {
  for (const artifact of entry.artifacts) {
    if (!artifact.url?.startsWith('https://')) {
      throw new Error(`Artifact ${artifact.name} has no immutable HTTPS URL`)
    }
    const url = new URL(artifact.url)
    if (url.username || url.password) throw new Error('Artifact URL embeds credentials')
    const response = await fetch(artifact.url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(120_000),
      headers: { 'user-agent': 'rackonte-release-postverify' },
    })
    if (!response.ok)
      throw new Error(`Artifact download failed for ${artifact.name}: HTTP ${response.status}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength !== artifact.sizeBytes) {
      throw new Error(`Artifact size mismatch for ${artifact.name}`)
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== artifact.checksum) {
      throw new Error(`Artifact checksum mismatch for ${artifact.name}`)
    }
    if (String(artifact.platform) === 'windows') {
      validateWindowsPeBytes(artifact.name, bytes)
    } else if (entry.component === 'agent' && String(artifact.platform) === 'linux') {
      validateLinuxElfBytes(artifact.name, bytes, String(artifact.architecture))
    }
  }
  for (const image of entry.containerImages ?? []) {
    if (!/^sha256:[a-f0-9]{64}$/.test(image.digest)) {
      throw new Error('Container image digest is not immutable')
    }
    if (image.tag === 'latest' && entry.channel !== 'stable') {
      throw new Error('Beta release must not record a latest image tag')
    }
  }
}
console.log(
  `release:postverify: verified catalog generation ${envelope.payload.generation ?? 'legacy'} and ${component}@${version}${flags.get('check-assets') ? ' with anonymous artifact downloads' : ''}`,
)
