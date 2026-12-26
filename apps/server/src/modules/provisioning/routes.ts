import type { ProvisioningHostOptionDTO } from '@monitoring/protocol'
import { AVAILABILITY_POLICIES, MACHINE_CATEGORIES } from '@monitoring/shared'
import type { Hono } from 'hono'
import { z } from 'zod'
import { requireAdmin, requireFreshSession } from '../../auth/middleware.ts'
import type { AppEnv } from '../../auth/types.ts'
import { ApiError } from '../../http/errors.ts'
import { actorOf } from '../../http/identity.ts'
import type { AppDependencies } from '../../http/types.ts'
import { parseBody } from '../../http/validation.ts'
import { resolvePlatform } from '../../services/platform.ts'

const scanSchema = z.object({
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65_535),
})

const approveKeySchema = z.object({
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65_535),
  keyType: z.string().min(1).max(64),
})

const installSchema = z.object({
  displayName: z.string().trim().min(1).max(60),
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65_535).default(22),
  username: z.string().trim().min(1).max(32),
  credentialRef: z.string().trim().min(1).max(60),
  hostKeyFingerprint: z.string().trim().min(1).max(128),
  provider: z.string().max(80).nullable().optional(),
  category: z.enum(MACHINE_CATEGORIES).optional(),
  availabilityPolicy: z.enum(AVAILABILITY_POLICIES).optional(),
  tags: z.array(z.string().max(48)).max(30).optional(),
  notes: z.string().max(4000).nullable().optional(),
})

const updateSchema = z
  .object({
    releaseId: z.string().uuid(),
    action: z.enum(['agent.update', 'agent.reinstall', 'agent.rollback']).default('agent.update'),
    force: z.boolean().default(false),
    previousReleaseId: z.string().uuid().nullable().optional(),
  })
  .strict()

const keyNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(
    (value) =>
      /^[A-Za-z0-9._-]+$/.test(value) &&
      value !== '.' &&
      value !== '..' &&
      !value.includes('..') &&
      !value.endsWith('.pub'),
    'Invalid SSH key name',
  )

const generateKeySchema = z.object({ name: keyNameSchema })

const uploadKeySchema = z.object({
  name: keyNameSchema,
  privateKey: z.string().min(1).max(65_536),
})

export function registerProvisioningRoutes(app: Hono<AppEnv>, deps: AppDependencies): void {
  const { services } = deps

  app.get('/api/v1/provisioning/options', requireAdmin(), async (c) => {
    const refresh = c.req.query('refresh')
    await services.provisioning.refreshDiscoveredHosts(refresh === '1' || refresh === 'true')
    const known = services.machines.listSummaries()
    const allowed = services.provisioning.listAllowedHosts()
    const seen = new Set<string>()
    const kindOf = (value: string): ProvisioningHostOptionDTO['kind'] =>
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) || value.includes(':')
        ? 'ip'
        : value.toLowerCase().endsWith('.ts.net')
          ? 'tailscale'
          : 'hostname'
    const knownMachine = (aliases: string[]) =>
      known.find((item) => {
        const aliasesLower = aliases.map((alias) => alias.toLowerCase())
        return (
          aliasesLower.includes(item.hostname.toLowerCase()) ||
          (item.tailscaleDnsName
            ? aliasesLower.includes(item.tailscaleDnsName.toLowerCase())
            : false) ||
          item.ipAddresses.some((address) => aliasesLower.includes(address.toLowerCase()))
        )
      })
    const hosts: ProvisioningHostOptionDTO[] = allowed
      .filter((value) => !value.startsWith('*.'))
      .filter((value) => {
        const key = value.toLowerCase()
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .map((value) => {
        const machine = knownMachine([value])
        return {
          value,
          label: machine ? `${machine.displayName} — ${value}` : value,
          kind: kindOf(value),
          source: 'allowlist',
        }
      })
    for (const peer of services.provisioning.listDiscoveredHosts()) {
      if (peer.aliases.some((alias) => seen.has(alias.toLowerCase()))) continue
      const machine = knownMachine(peer.aliases)
      const baseLabel = machine
        ? `${machine.displayName} — ${peer.value}`
        : peer.label === peer.value
          ? peer.value
          : `${peer.label} — ${peer.value}`
      hosts.push({
        value: peer.value,
        label: peer.online ? baseLabel : `${baseLabel} (offline)`,
        kind: kindOf(peer.value),
        source: 'tailscale',
        online: peer.online,
      })
      for (const alias of peer.aliases) seen.add(alias.toLowerCase())
    }
    return c.json({
      enabled: services.config.provisioningEnabled,
      keyManagementEnabled: services.provisioning.keyManagementEnabled(),
      hosts,
      wildcards: allowed.filter((value) => value.startsWith('*.')),
      credentials: services.provisioning.listCredentialRefs(),
      keys: services.provisioning.listKeys(),
      tailscale: services.provisioning.tailscaleStatus(),
    })
  })

  app.get('/api/v1/provisioning/host-keys', requireAdmin(), (c) =>
    c.json(services.provisioning.listHostKeys()),
  )

  app.post(
    '/api/v1/provisioning/host-keys/scan',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      const body = parseBody(scanSchema, await c.req.json())
      return c.json(await services.provisioning.scanHost(body.host, body.port))
    },
  )

  app.post(
    '/api/v1/provisioning/host-keys/approve',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      const body = parseBody(approveKeySchema, await c.req.json())
      services.provisioning.approveHostKey(body.host, body.port, body.keyType, actorOf(c))
      services.audit.log(
        { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
        'provisioning.host_key.approved',
        { type: 'ssh_host_key', id: `${body.host}:${body.port}` },
        { keyType: body.keyType },
      )
      return c.json({ approved: true })
    },
  )

  app.post(
    '/api/v1/provisioning/keys/generate',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      const body = parseBody(generateKeySchema, await c.req.json())
      const job = await services.provisioning.requestKeyGeneration(body, actorOf(c))
      services.audit.log(
        { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
        'provisioning.key.generate_requested',
        { type: 'provisioning_key', id: body.name },
        { jobId: job.id },
      )
      return c.json(job)
    },
  )

  app.post('/api/v1/provisioning/keys/upload', requireAdmin(), requireFreshSession(), async (c) => {
    const body = parseBody(uploadKeySchema, await c.req.json())
    const job = await services.provisioning.requestKeyUpload(body, actorOf(c))
    services.audit.log(
      { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
      'provisioning.key.upload_requested',
      { type: 'provisioning_key', id: body.name },
      { jobId: job.id },
    )
    return c.json(job)
  })

  app.get('/api/v1/provisioning/jobs', requireAdmin(), (c) =>
    c.json(services.provisioning.listJobs(Math.min(Number(c.req.query('limit') ?? 50), 200))),
  )

  app.get('/api/v1/provisioning/jobs/:id', requireAdmin(), (c) =>
    c.json(services.provisioning.getJob(c.req.param('id'))),
  )

  app.post('/api/v1/provisioning/jobs', requireAdmin(), requireFreshSession(), async (c) => {
    const body = parseBody(installSchema, await c.req.json())
    const job = await services.provisioning.createInstallJob(body, actorOf(c))
    services.audit.log(
      { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
      'provisioning.job.created',
      { type: 'provisioning_job', id: job.id },
      { host: body.host, port: body.port, username: body.username },
    )
    return c.json(job)
  })

  app.post('/api/v1/provisioning/jobs/:id/cancel', requireAdmin(), requireFreshSession(), (c) => {
    const job = services.provisioning.cancelJob(c.req.param('id'))
    services.audit.log(
      { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
      'provisioning.job.cancelled',
      { type: 'provisioning_job', id: job.id },
    )
    return c.json(job)
  })

  app.post(
    '/api/v1/machines/:id/agent-update',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      const machineId = c.req.param('id')
      const body = parseBody(updateSchema, await c.req.json())
      const machine = services.machines.getRow(machineId)
      if (
        machine &&
        resolvePlatform({
          platform: machine.platform,
          os: machine.os,
          capabilities: machine.capabilities,
        }) === 'windows'
      ) {
        // Windows agents use the capability-gated, signed agent_update.v1
        // transport even without SSH. The request body remains the existing
        // machine update contract: releaseId/action/force/previousReleaseId.
        const actor = actorOf(c)
        if (body.action === 'agent.reinstall') {
          throw new ApiError(
            422,
            'unsupported_operation',
            'Windows agent reinstall is not supported over agent_update.v1; use the signed Windows installer for manual reinstall',
          )
        }
        if (body.action === 'agent.rollback') {
          let targetVersion: string | undefined
          if (body.previousReleaseId) {
            const target = services.releases.get(body.previousReleaseId)
            if (!target) {
              throw new ApiError(404, 'release_not_found', 'Agent release not found')
            }
            if (target.platform !== 'windows' || target.arch !== 'amd64') {
              throw new ApiError(
                422,
                'unsupported_platform',
                'Windows agent rollback requires a Windows/amd64 release artifact',
              )
            }
            targetVersion = target.version
          }
          const job = services.agentUpdates.enqueueJob({
            machineId,
            operation: 'rollback',
            ...(targetVersion ? { version: targetVersion } : {}),
            actor,
          })
          return c.json(job)
        }
        const release = services.releases.get(body.releaseId)
        if (!release) {
          throw new ApiError(404, 'release_not_found', 'Agent release not found')
        }
        if (release.platform !== 'windows' || release.arch !== 'amd64') {
          throw new ApiError(
            422,
            'unsupported_platform',
            'Windows agent updates require a Windows/amd64 release artifact',
          )
        }
        const job = services.agentUpdates.enqueueJob({
          machineId,
          operation: 'update',
          version: release.version,
          actor,
        })
        return c.json(job)
      }
      const job = await services.provisioning.createUpdateJob(
        machineId,
        body.releaseId,
        actorOf(c),
        {
          action: body.action,
          force: body.force,
          previousReleaseId: body.previousReleaseId,
        },
      )
      services.audit.log(
        { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
        'agent.update.queued',
        { type: 'machine', id: machineId },
        { releaseId: body.releaseId, jobId: job.id },
      )
      return c.json(job)
    },
  )
}
