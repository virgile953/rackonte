import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { runKeyJob, syncProvisioningKeys } from '../apps/server/src/services/provisioning/keys.ts'
import type { ProvisioningWorkerContext } from '../apps/server/src/services/provisioning/worker/context.ts'
import { ProvisioningJobStore } from '../apps/server/src/services/provisioning/worker/job-store.ts'
import { createSshRunner } from '../apps/server/src/services/provisioning/worker/ssh-runner.ts'
import { createTestContext, type TestContext } from './helpers.ts'

function worker(context: TestContext): {
  ctx: ProvisioningWorkerContext
  store: ProvisioningJobStore
} {
  const store = new ProvisioningJobStore(
    context.services.db,
    context.services.bus,
    context.services.logger,
  )
  return {
    store,
    ctx: {
      db: context.services.db,
      config: context.services.config,
      enrollment: context.services.enrollment,
      service: context.services.provisioning,
      store,
      logger: context.services.logger,
      ssh: createSshRunner,
    },
  }
}

function keygen(destination: string, comment = 'test'): void {
  const result = spawnSync(
    '/usr/bin/ssh-keygen',
    ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', destination],
    { encoding: 'utf8' },
  )
  if (result.status !== 0) {
    throw new Error(`ssh-keygen failed: ${result.stderr || result.error?.message}`)
  }
}

describe('provisioning SSH keys', () => {
  test('generates a key job, stores the private key with mode 0600 and lists only metadata', async () => {
    const context = createTestContext({
      operatingMode: 'provisioning',
      provisioningAllowedHosts: ['10.10.0.10'],
    })
    try {
      const service = context.services.provisioning
      const queued = await service.requestKeyGeneration({ name: 'deploy-test' }, 'admin')
      expect(queued).toMatchObject({ type: 'key', status: 'queued', action: 'key.generate' })
      expect(queued.params).toEqual({ name: 'deploy-test', source: 'generated' })
      await expect(service.requestKeyGeneration({ name: 'deploy-test' }, 'admin')).rejects.toThrow(
        /already queued/,
      )
      const { ctx, store } = worker(context)
      const claimed = store.claim(Date.now())
      expect(claimed?.id).toBe(queued.id)
      await runKeyJob(ctx, claimed!)
      expect(service.getJob(queued.id)).toMatchObject({ status: 'completed' })
      const keys = service.listKeys()
      expect(keys).toHaveLength(1)
      expect(keys[0]).toMatchObject({
        name: 'deploy-test',
        source: 'generated',
        keyType: 'ssh-ed25519',
        createdBy: 'admin',
      })
      expect(keys[0]?.publicKey).toStartWith('ssh-ed25519 ')
      expect(keys[0]?.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)
      const privatePath = path.join(context.services.config.provisioningKeyDir, 'deploy-test')
      expect(existsSync(privatePath)).toBe(true)
      expect(statSync(privatePath).mode & 0o777).toBe(0o600)
      expect(existsSync(`${privatePath}.pub`)).toBe(true)
      expect(service.listCredentialRefs()).toEqual(['deploy-test'])
      await expect(service.requestKeyGeneration({ name: 'deploy-test' }, 'admin')).rejects.toThrow(
        /already exists/,
      )
      expect(() =>
        service.validateTarget({
          displayName: 'target',
          host: '10.10.0.10',
          port: 22,
          username: 'deploy',
          credentialRef: 'deploy-test',
          hostKeyFingerprint: `SHA256:${'a'.repeat(43)}`,
        }),
      ).not.toThrow()
      expect(() =>
        service.validateTarget({
          displayName: 'target',
          host: '10.10.0.10',
          port: 22,
          username: 'deploy',
          credentialRef: 'missing-key',
          hostKeyFingerprint: `SHA256:${'a'.repeat(43)}`,
        }),
      ).toThrow(/not present/)
    } finally {
      context.close()
    }
  })

  test('accepts an uploaded private key in the handoff inbox and cleans it after storage', async () => {
    const context = createTestContext({ operatingMode: 'managed' })
    try {
      const service = context.services.provisioning
      const sourceDir = path.join(context.dir, 'upload-source')
      mkdirSync(sourceDir, { recursive: true })
      const sourcePath = path.join(sourceDir, 'id_ed25519')
      keygen(sourcePath, 'upload-test')
      const privateKey = readFileSync(sourcePath, 'utf8')
      const queued = await service.requestKeyUpload({ name: 'uploaded-test', privateKey }, 'admin')
      const inboxFile = (queued.params as { inboxFile?: string }).inboxFile
      expect(inboxFile).toBeTruthy()
      const inboxPath = path.join(
        context.services.config.provisioningKeyInboxDir,
        inboxFile as string,
      )
      expect(existsSync(inboxPath)).toBe(true)
      expect(statSync(inboxPath).mode & 0o777).toBe(0o640)
      const { ctx, store } = worker(context)
      const claimed = store.claim(Date.now())
      expect(claimed?.id).toBe(queued.id)
      await runKeyJob(ctx, claimed!)
      expect(service.getJob(queued.id)).toMatchObject({ status: 'completed' })
      expect(existsSync(inboxPath)).toBe(false)
      const target = path.join(context.services.config.provisioningKeyDir, 'uploaded-test')
      expect(readFileSync(target, 'utf8')).toBe(privateKey)
      expect(statSync(target).mode & 0o777).toBe(0o600)
      expect(service.listKeys().find((key) => key.name === 'uploaded-test')).toMatchObject({
        source: 'uploaded',
        keyType: 'ssh-ed25519',
      })
      expect(JSON.stringify(service.getJob(queued.id))).not.toContain('PRIVATE KEY')
      expect(JSON.stringify(context.services.audit.list(50))).not.toContain('PRIVATE KEY')

      const pending = await service.requestKeyUpload({ name: 'cancel-upload', privateKey }, 'admin')
      const pendingFile = (pending.params as { inboxFile?: string }).inboxFile as string
      const pendingPath = path.join(context.services.config.provisioningKeyInboxDir, pendingFile)
      expect(existsSync(pendingPath)).toBe(true)
      expect(service.cancelJob(pending.id).status).toBe('cancelled')
      expect(existsSync(pendingPath)).toBe(false)
    } finally {
      context.close()
    }
  })

  test('rejects invalid uploads and removes the handoff file', async () => {
    const context = createTestContext({ operatingMode: 'provisioning' })
    try {
      const service = context.services.provisioning
      const invalidPrivateKey =
        '-----BEGIN OPENSSH PRIVATE KEY-----\nnot-a-valid-key\n-----END OPENSSH PRIVATE KEY-----\n'
      const queued = await service.requestKeyUpload(
        { name: 'bad-key', privateKey: invalidPrivateKey },
        'admin',
      )
      const inboxFile = (queued.params as { inboxFile: string }).inboxFile
      const inboxPath = path.join(context.services.config.provisioningKeyInboxDir, inboxFile)
      const { ctx, store } = worker(context)
      const claimed = store.claim(Date.now())
      expect(claimed?.id).toBe(queued.id)
      await runKeyJob(ctx, claimed!)
      expect(service.getJob(queued.id)).toMatchObject({ status: 'failed' })
      expect(service.getJob(queued.id).error).toMatch(/not a valid unencrypted SSH private key/i)
      expect(existsSync(inboxPath)).toBe(false)
      expect(existsSync(path.join(context.services.config.provisioningKeyDir, 'bad-key'))).toBe(
        false,
      )
      expect(service.listKeys()).toEqual([])
      expect(JSON.stringify(service.getJob(queued.id))).not.toContain('not-a-valid-key')
      await expect(
        service.requestKeyUpload({ name: '../escape', privateKey: invalidPrivateKey }, 'admin'),
      ).rejects.toMatchObject({ code: 'invalid_key_name' })
    } finally {
      context.close()
    }
  })

  test('reconciles external key files and removes stale metadata', () => {
    const context = createTestContext({ operatingMode: 'provisioning' })
    try {
      const keyDir = context.services.config.provisioningKeyDir
      mkdirSync(keyDir, { recursive: true })
      const external = path.join(keyDir, 'external-key')
      keygen(external, 'external')
      syncProvisioningKeys(context.services.db, context.services.config)
      expect(context.services.provisioning.listKeys()).toEqual([
        expect.objectContaining({
          name: 'external-key',
          source: 'external',
          keyType: 'ssh-ed25519',
        }),
      ])
      rmSync(external, { force: true })
      rmSync(`${external}.pub`, { force: true })
      syncProvisioningKeys(context.services.db, context.services.config)
      expect(context.services.provisioning.listKeys()).toEqual([])
    } finally {
      context.close()
    }
  })

  test('requires managed or provisioning mode and refuses demonstration mode', async () => {
    const monitoring = createTestContext({ operatingMode: 'monitoring' })
    try {
      expect(monitoring.services.provisioning.keyManagementEnabled()).toBe(false)
      await expect(
        monitoring.services.provisioning.requestKeyGeneration({ name: 'blocked' }, 'admin'),
      ).rejects.toMatchObject({ code: 'management_disabled' })
    } finally {
      monitoring.close()
    }
    const demo = createTestContext({ operatingMode: 'provisioning', demoMode: true })
    try {
      expect(demo.services.provisioning.keyManagementEnabled()).toBe(false)
      await expect(
        demo.services.provisioning.requestKeyGeneration({ name: 'blocked' }, 'admin'),
      ).rejects.toMatchObject({ code: 'demo_mode' })
    } finally {
      demo.close()
    }
  })
})
