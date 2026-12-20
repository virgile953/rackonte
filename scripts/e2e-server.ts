import { Database } from 'bun:sqlite'
import { createHash, sign } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = '/tmp/monitoring-playwright'
const currentServerVersion = (
  JSON.parse(readFileSync(join(process.cwd(), 'version.json'), 'utf8')) as { server: string }
).server
const [serverMajor, serverMinor, serverPatch] = currentServerVersion.split('.').map(Number)
const fixtureServerVersion = `${serverMajor}.${serverMinor}.${(serverPatch ?? 0) + 1}`
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
mkdirSync(join(root, 'data'), { recursive: true })
mkdirSync(join(root, 'artifacts'), { recursive: true })

process.env.NODE_ENV = 'development'
process.env.APP_URL = 'http://127.0.0.1:4173'
process.env.APP_PORT = '4173'
process.env.APP_BIND_HOST = '127.0.0.1'
process.env.AGENT_PORT = '4174'
process.env.AGENT_BIND_HOST = '127.0.0.1'
process.env.AGENT_PUBLIC_URL = 'http://127.0.0.1:4174'
process.env.DATABASE_PATH = join(root, 'monitoring.sqlite')
process.env.DATA_DIR = join(root, 'data')
process.env.PROVISIONING_KEY_DIR = join(root, 'ssh-keys')
process.env.PROVISIONING_KEY_INBOX_DIR = join(root, 'key-inbox')
process.env.ARTIFACTS_DIR = join(root, 'artifacts')
process.env.AGENT_ARTIFACTS_DIR = join(root, 'artifacts')
process.env.ADMIN_EMAIL = 'admin@example.com'
process.env.ADMIN_PASSWORD = 'correct-horse-battery'
process.env.SIMULATOR_ENABLED = 'true'
process.env.SIMULATOR_LOOP = 'true'
process.env.LOG_LEVEL = 'warn'
process.env.OPERATING_MODE = 'provisioning'
process.env.INSTALLATION_METHOD = 'docker-compose'
process.env.PROVISIONING_ALLOWED_HOSTS = '10.10.0.10'
process.env.ARTIFACT_CACHE_DIR = join(root, 'artifact-cache')
mkdirSync(join(root, 'artifact-cache'), { recursive: true })

const { createTestSigningIdentity, MockReleaseRepository } = await import(
  '../tests/helpers/mock-release-repo.ts'
)
const identity = createTestSigningIdentity()
process.env.RELEASE_CATALOG_PUBLIC_KEY = identity.publicKey
process.env.AGENT_SIGNING_PUBLIC_KEY = identity.publicKey

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

const mockArtifacts: Record<string, Buffer> = {}
function artifact(
  name: string,
  content: string,
): { name: string; checksum: string; sizeBytes: number } {
  const bytes = Buffer.from(content)
  mockArtifacts[name] = bytes
  return { name, checksum: sha256(bytes), sizeBytes: bytes.byteLength }
}
const agent063Amd = artifact('monitoring-agent-0.6.3-linux-amd64', 'agent 0.6.3 amd64')
const agent063Arm = artifact('monitoring-agent-0.6.3-linux-arm64', 'agent 0.6.3 arm64')
const agent070Amd = artifact('monitoring-agent-0.7.0-linux-amd64', 'agent 0.7.0 amd64')
const agent070Arm = artifact('monitoring-agent-0.7.0-linux-arm64', 'agent 0.7.0 arm64')
const agentBetaAmd = artifact('monitoring-agent-0.8.0-beta.1-linux-amd64', 'agent beta amd64')
const agentBetaArm = artifact('monitoring-agent-0.8.0-beta.1-linux-arm64', 'agent beta arm64')
const server013Amd = artifact(
  `monitoring-server-${fixtureServerVersion}-linux-amd64.tar.gz`,
  `server ${fixtureServerVersion} amd64`,
)
const server013Arm = artifact(
  `monitoring-server-${fixtureServerVersion}-linux-arm64.tar.gz`,
  `server ${fixtureServerVersion} arm64`,
)
const localReleases = [
  {
    version: '0.6.3',
    arch: 'amd64',
    checksum: agent063Amd.checksum,
    sizeBytes: agent063Amd.sizeBytes,
    protocolVersion: 1,
    buildTimestamp: 1_796_000_000_000,
    channel: 'stable',
    artifactFile: agent063Amd.name,
  },
]
writeFileSync(join(root, 'artifacts', agent063Amd.name), mockArtifacts[agent063Amd.name])
writeFileSync(
  join(root, 'artifacts', 'manifest.json'),
  JSON.stringify({
    releases: localReleases,
    signature: sign(null, Buffer.from(JSON.stringify(localReleases)), identity.privateKey).toString(
      'base64',
    ),
  }),
)
const mockRepo = MockReleaseRepository.create({
  privateKey: identity.privateKey,
  releases: [],
  artifacts: mockArtifacts,
})
await mockRepo.start()
mockRepo.setBehavior(agentBetaAmd.name, 'tampered')
mockRepo.setBehavior(agentBetaArm.name, 'tampered')

const publishedAt = 1_796_000_000_000
const absolute = (item: { name: string }) => `${mockRepo.url}artifacts/${item.name}`
const mockReleases = [
  {
    component: 'server' as const,
    version: fixtureServerVersion,
    channel: 'stable' as const,
    releaseId: `server-${fixtureServerVersion}`,
    publishedAt,
    sourceRevision: 'eeee2e0000000000000000000000000000000001',
    notes: `Server ${fixtureServerVersion} improves release verification and update discovery.`,
    platforms: ['linux'],
    architectures: ['amd64' as const, 'arm64' as const],
    artifacts: [
      {
        id: `server-${fixtureServerVersion}-amd64`,
        ...server013Amd,
        platform: 'linux' as const,
        architecture: 'amd64' as const,
        url: absolute(server013Amd),
      },
      {
        id: `server-${fixtureServerVersion}-arm64`,
        ...server013Arm,
        platform: 'linux' as const,
        architecture: 'arm64' as const,
        url: absolute(server013Arm),
      },
    ],
    minimumServerVersion: null,
    protocolRange: { minimum: 1, maximum: 1 },
    databaseMigration: '0012_provisioning_keys',
    upgradeNotes: 'Create and verify a SQLite backup before upgrading.',
    rollbackNotes: 'Restore the pre-upgrade backup before starting an older server image.',
  },
  {
    component: 'agent' as const,
    version: '0.6.3',
    channel: 'stable' as const,
    releaseId: 'agent-0.6.3',
    publishedAt,
    sourceRevision: 'eeee2e0000000000000000000000000000000000',
    notes: 'Current baseline agent release.',
    platforms: ['linux'],
    architectures: ['amd64' as const, 'arm64' as const],
    artifacts: [
      {
        id: 'agent-0.6.3-amd64',
        ...agent063Amd,
        platform: 'linux' as const,
        architecture: 'amd64' as const,
        url: absolute(agent063Amd),
      },
      {
        id: 'agent-0.6.3-arm64',
        ...agent063Arm,
        platform: 'linux' as const,
        architecture: 'arm64' as const,
        url: absolute(agent063Arm),
      },
    ],
    minimumServerVersion: '0.1.0',
    protocolRange: { minimum: 1, maximum: 1 },
    databaseMigration: null,
    upgradeNotes: null,
    rollbackNotes: 'Rollback preserves enrollment credentials and local configuration.',
  },
  {
    component: 'agent' as const,
    version: '0.7.0',
    channel: 'stable' as const,
    releaseId: 'agent-0.7.0',
    publishedAt,
    sourceRevision: 'eeee2e0000000000000000000000000000000002',
    notes: 'Agent 0.7.0 adds faster collection and preserves local configuration ownership.',
    platforms: ['linux'],
    architectures: ['amd64' as const, 'arm64' as const],
    artifacts: [
      {
        id: 'agent-0.7.0-amd64',
        ...agent070Amd,
        platform: 'linux' as const,
        architecture: 'amd64' as const,
        url: absolute(agent070Amd),
      },
      {
        id: 'agent-0.7.0-arm64',
        ...agent070Arm,
        platform: 'linux' as const,
        architecture: 'arm64' as const,
        url: absolute(agent070Arm),
      },
    ],
    minimumServerVersion: '0.1.0',
    protocolRange: { minimum: 1, maximum: 1 },
    databaseMigration: null,
    upgradeNotes: 'No database migration is required for the agent.',
    rollbackNotes: 'Rollback preserves enrollment credentials and local configuration.',
  },
  {
    component: 'agent' as const,
    version: '0.8.0-beta.1',
    channel: 'beta' as const,
    releaseId: 'agent-0.8.0-beta.1',
    publishedAt,
    sourceRevision: 'eeee2e0000000000000000000000000000000003',
    notes: 'Beta agent release used for simulated verification failure scenarios.',
    platforms: ['linux'],
    architectures: ['amd64' as const],
    artifacts: [
      {
        id: 'agent-0.8.0-beta.1-amd64',
        ...agentBetaAmd,
        platform: 'linux' as const,
        architecture: 'amd64' as const,
        url: absolute(agentBetaAmd),
      },
    ],
    minimumServerVersion: '0.1.0',
    protocolRange: { minimum: 1, maximum: 1 },
    databaseMigration: null,
    upgradeNotes: null,
    rollbackNotes: null,
  },
]
mockRepo.updateCatalog(mockReleases)
writeFileSync(
  join(root, 'mock-release.json'),
  JSON.stringify({ catalogUrl: mockRepo.catalogUrl(), publicKey: identity.publicKey }),
)

const { createConfig } = await import('../apps/server/src/config.ts')
const { initDatabase } = await import('../apps/server/src/database.ts')
const { createLogger } = await import('../apps/server/src/logger.ts')
const { bootstrapAdministrator, createCredentialUser } = await import(
  '../apps/server/src/auth/bootstrap.ts'
)
const config = createConfig()
const logger = createLogger(config.logLevel)
const runtime = initDatabase(config, logger)
await bootstrapAdministrator(config, runtime.db, logger)
await createCredentialUser(runtime.db, {
  name: 'Read Only Viewer',
  email: 'viewer@example.com',
  password: 'correct-horse-battery',
  role: 'viewer',
})
await createCredentialUser(runtime.db, {
  name: 'Stale Administrator',
  email: 'stale-admin@example.com',
  password: 'correct-horse-battery',
  role: 'admin',
})
runtime.close()

await import('./seed-simulator.ts')
{
  const db = new Database(process.env.DATABASE_PATH)
  try {
    const now = Date.now()
    const fingerprint = `SHA256:${'A'.repeat(43)}=`
    db.exec('PRAGMA busy_timeout = 5000')
    db.query(
      `UPDATE machines SET
         management_enabled = 1, ssh_host = '10.10.0.10', ssh_port = 22,
         ssh_username = 'deploy', ssh_credential_ref = 'e2e-deploy',
         ssh_host_key_fingerprint = ?, passwordless_sudo = 1,
         host_key_status = 'approved', architecture = 'x86_64', os = 'Ubuntu',
         agent_version = '0.6.3', updated_at = ?
       WHERE hostname = 'sim-oci-free'`,
    ).run(fingerprint, now)
    db.query(
      `INSERT OR REPLACE INTO ssh_host_keys
         (host, port, key_type, fingerprint, public_key, status, first_seen_at, approved_at, approved_by)
       VALUES ('10.10.0.10', 22, 'ssh-ed25519', ?, 'ssh-ed25519 e2e', 'approved', ?, ?, 'e2e')`,
    ).run(fingerprint, now, now)
  } finally {
    db.close()
  }
}
await import('../apps/server/src/index.ts')
