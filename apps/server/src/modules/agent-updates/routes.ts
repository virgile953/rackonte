import type { Hono } from 'hono'
import { z } from 'zod'
import { requireAdmin, requireFreshSession } from '../../auth/middleware.ts'
import type { AppEnv } from '../../auth/types.ts'
import { ApiError } from '../../http/errors.ts'
import { actorOf } from '../../http/identity.ts'
import type { AppDependencies } from '../../http/types.ts'
import { parseBody } from '../../http/validation.ts'
import { AgentUpdateError } from '../../services/agent-updates/errors.ts'

const semverSchema = z
  .string()
  .max(64)
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)

const enqueueSchema = z
  .object({
    machineId: z.string().trim().min(1).max(128),
    operation: z.enum(['update', 'rollback']),
    version: semverSchema.optional(),
    rollbackVersion: semverSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.operation === 'update') {
      if (!value.version) {
        context.addIssue({
          code: 'custom',
          path: ['version'],
          message: 'Update requests require a target version',
        })
      }
      if (value.rollbackVersion !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['rollbackVersion'],
          message: 'Update requests must not include rollbackVersion',
        })
      }
    }
  })

const rollbackSchema = z
  .object({
    machineId: z.string().trim().min(1).max(128),
    version: semverSchema.optional(),
    rollbackVersion: semverSchema.optional(),
  })
  .strict()

function translate(error: unknown): never {
  if (error instanceof AgentUpdateError) {
    throw new ApiError(error.status, error.code, error.message)
  }
  if (
    error &&
    typeof error === 'object' &&
    'status' in error &&
    'code' in error &&
    'message' in error
  ) {
    const typed = error as { status: number; code: string; message: string }
    throw new ApiError(typed.status as 400, typed.code, typed.message)
  }
  throw error
}

export function registerAgentUpdateRoutes(app: Hono<AppEnv>, deps: AppDependencies): void {
  const { services } = deps

  app.get('/api/v1/software-updates/agent-updates/jobs', requireAdmin(), (c) =>
    c.json({ jobs: services.agentUpdates.listJobs(Number(c.req.query('limit') ?? 100)) }),
  )

  app.get('/api/v1/software-updates/agent-updates/jobs/:id', requireAdmin(), (c) => {
    try {
      return c.json(services.agentUpdates.getJob(c.req.param('id')))
    } catch (error) {
      return translate(error)
    }
  })

  app.post(
    '/api/v1/software-updates/agent-updates/jobs',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      try {
        const body = parseBody(enqueueSchema, await c.req.json())
        const job = services.agentUpdates.enqueueJob({
          machineId: body.machineId,
          operation: body.operation,
          ...(body.version ? { version: body.version } : {}),
          ...(body.rollbackVersion ? { rollbackVersion: body.rollbackVersion } : {}),
          actor: actorOf(c),
        })
        return c.json(job, 201)
      } catch (error) {
        return translate(error)
      }
    },
  )

  app.post(
    '/api/v1/software-updates/agent-updates/rollback',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      try {
        const body = parseBody(rollbackSchema, await c.req.json())
        const job = services.agentUpdates.enqueueJob({
          machineId: body.machineId,
          operation: 'rollback',
          ...(body.version ? { version: body.version } : {}),
          ...(body.rollbackVersion ? { rollbackVersion: body.rollbackVersion } : {}),
          actor: actorOf(c),
        })
        return c.json(job, 201)
      } catch (error) {
        return translate(error)
      }
    },
  )

  app.post(
    '/api/v1/software-updates/agent-updates/jobs/:id/reconcile',
    requireAdmin(),
    requireFreshSession(),
    (c) => {
      try {
        return c.json(services.agentUpdates.reconcileJob(c.req.param('id'), actorOf(c)))
      } catch (error) {
        return translate(error)
      }
    },
  )
}
