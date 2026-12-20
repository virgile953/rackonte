import { AVAILABILITY_POLICIES, MACHINE_CATEGORIES } from '@monitoring/shared'
import type { Hono } from 'hono'
import { z } from 'zod'
import { requireAdmin, requireFreshSession } from '../../auth/middleware.ts'
import type { AppEnv } from '../../auth/types.ts'
import { ApiError } from '../../http/errors.ts'
import { actorOf } from '../../http/identity.ts'
import type { AppDependencies } from '../../http/types.ts'
import { parseBody } from '../../http/validation.ts'

const machinePatchSchema = z.object({
  displayName: z.string().trim().min(1).max(60).optional(),
  category: z.enum(MACHINE_CATEGORIES).optional(),
  availabilityPolicy: z.enum(AVAILABILITY_POLICIES).optional(),
  provider: z.string().max(80).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(48)).max(30).optional(),
  notes: z.string().max(4000).nullable().optional(),
  unreachableAfterSeconds: z.number().int().min(10).max(600).optional(),
  offlineAfterSeconds: z.number().int().min(30).max(3600).optional(),
  incidentGraceSeconds: z.number().int().min(0).max(3600).optional(),
  maintenanceUntil: z.number().int().nullable().optional(),
  incidentsMuted: z.boolean().optional(),
  monitoringEnabled: z.boolean().optional(),
})

const managementSchema = z.object({
  enabled: z.boolean().optional(),
  host: z.string().trim().min(1).max(253).nullable().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().trim().min(1).max(32).nullable().optional(),
  credentialRef: z.string().trim().min(1).max(60).nullable().optional(),
  network: z.enum(['tailscale', 'lan', 'public', 'custom']).nullable().optional(),
})

const actionSchema = z.object({
  actionId: z.string().min(1).max(80),
  params: z.record(z.string(), z.unknown()).default({}),
  confirm: z.string().max(80).nullable().optional(),
  idempotencyKey: z.string().min(8).max(60).nullable().optional(),
  deferredUntil: z.number().int().nullable().optional(),
})

const authorizationSchema = z.object({
  kind: z.enum(['service', 'container', 'backup']),
  target: z.string().trim().min(1).max(200),
})

const deleteMachineSchema = z.object({
  force: z.boolean().optional(),
})

const wolSchema = z.object({
  macAddress: z.string().regex(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i),
  broadcastAddress: z.string().min(7).max(45),
  network: z.string().min(1).max(32),
  relayMachineId: z.string().uuid().nullable(),
  verifyTimeoutSeconds: z.number().int().min(30).max(900).default(120),
  enabled: z.boolean().default(true),
})

export function registerMachineManagementRoutes(app: Hono<AppEnv>, deps: AppDependencies): void {
  const { services } = deps

  app.patch('/api/v1/machines/:id', requireAdmin(), async (c) => {
    const id = c.req.param('id')
    const patch = parseBody(machinePatchSchema, await c.req.json())
    const summary = services.machines.update(id, patch)
    services.audit.log(
      { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
      'machine.updated',
      { type: 'machine', id },
      { fields: Object.keys(patch) },
    )
    return c.json(summary)
  })

  app.patch('/api/v1/machines/:id/management', requireAdmin(), requireFreshSession(), async (c) => {
    const id = c.req.param('id')
    const patch = parseBody(managementSchema, await c.req.json())
    return c.json(services.operations.updateManagement(id, patch, actorOf(c)))
  })

  app.get('/api/v1/operations', (c) => {
    const machineId = c.req.query('machineId')
    const limit = Math.min(Number(c.req.query('limit') ?? 100), 200)
    return c.json(services.operations.listJobs(machineId, limit))
  })

  app.get('/api/v1/operations/:id', requireAdmin(), (c) =>
    c.json(services.provisioning.getJob(c.req.param('id'))),
  )

  app.post('/api/v1/machines/:id/actions', requireAdmin(), requireFreshSession(), async (c) => {
    const id = c.req.param('id')
    const body = parseBody(actionSchema, await c.req.json())
    const job = services.operations.createOperation({
      machineId: id,
      actionId: body.actionId,
      params: body.params,
      actor: actorOf(c),
      confirm: body.confirm,
      idempotencyKey: body.idempotencyKey,
      deferredUntil: body.deferredUntil,
    })
    services.audit.log(
      { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
      'operation.create',
      { type: 'machine', id },
      { action: body.actionId, jobId: job.id },
    )
    return c.json(job)
  })

  app.post(
    '/api/v1/machines/:id/authorizations',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      const body = parseBody(authorizationSchema, await c.req.json())
      return c.json(
        services.operations.addAuthorization({
          machineId: c.req.param('id'),
          kind: body.kind,
          target: body.target,
          actor: actorOf(c),
        }),
      )
    },
  )

  app.delete(
    '/api/v1/machines/:id/authorizations/:authorizationId',
    requireAdmin(),
    requireFreshSession(),
    (c) => {
      services.operations.removeAuthorization(
        c.req.param('id'),
        c.req.param('authorizationId'),
        actorOf(c),
      )
      return c.json({ removed: true })
    },
  )

  app.put('/api/v1/machines/:id/wol', requireAdmin(), requireFreshSession(), async (c) => {
    const body = parseBody(wolSchema, await c.req.json())
    return c.json(services.operations.saveWol(c.req.param('id'), body, actorOf(c)))
  })

  app.delete('/api/v1/machines/:id/wol', requireAdmin(), requireFreshSession(), (c) => {
    services.operations.removeWol(c.req.param('id'), actorOf(c))
    return c.json({ removed: true })
  })

  app.post('/api/v1/machines/:id/approve', requireAdmin(), requireFreshSession(), (c) => {
    const id = c.req.param('id')
    services.machines.approve(id)
    services.audit.log(
      { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
      'machine.approved',
      { type: 'machine', id },
    )
    return c.json(services.machines.getSummary(id))
  })

  app.delete('/api/v1/machines/:id', requireAdmin(), requireFreshSession(), async (c) => {
    const id = c.req.param('id')
    const raw = await c.req.text()
    let force = false
    if (raw.trim().length > 0) {
      let value: unknown
      try {
        value = JSON.parse(raw)
      } catch {
        throw new ApiError(400, 'validation_error', 'Request body must be valid JSON')
      }
      force = parseBody(deleteMachineSchema, value).force ?? false
    }
    const result = await services.machineDeletion.deleteMachine(id, {
      requestedBy: actorOf(c),
      force,
    })
    services.audit.log(
      { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
      'machine.removed',
      { type: 'machine', id },
      { agentUninstalled: result.agentUninstalled, localOnly: result.localOnly },
    )
    return c.json(result)
  })
}
