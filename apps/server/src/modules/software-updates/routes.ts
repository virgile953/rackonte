import type { UpdatePreferencesPatch, UpdateSettingsPatch } from '@monitoring/protocol'
import type { Hono } from 'hono'
import { z } from 'zod'
import { requireAdmin, requireFreshSession } from '../../auth/middleware.ts'
import type { AppEnv } from '../../auth/types.ts'
import { ApiError } from '../../http/errors.ts'
import { actorOf } from '../../http/identity.ts'
import type { AppDependencies } from '../../http/types.ts'
import { parseBody } from '../../http/validation.ts'
import { coordinator, prepareServerUpdate } from '../../services/server-updates/client.ts'
import { request } from '../../services/server-updates/lifecycle.ts'
import { SoftwareUpdateError } from '../../services/software-updates/errors.ts'

const settingsPatchSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    enabled: z.boolean().optional(),
    offline: z.boolean().optional(),
    activeSource: z.enum(['local', 'http', 'official']).optional(),
    sourceUrl: z.string().max(2048).nullable().optional(),
    sourceName: z.string().max(120).optional(),
    serverChannel: z.enum(['stable', 'beta']).optional(),
    agentChannel: z.enum(['stable', 'beta']).optional(),
    automaticChecks: z.boolean().optional(),
    checkIntervalMinutes: z.number().int().min(5).max(10_080).optional(),
    automaticDownload: z.boolean().optional(),
    cacheRetention: z.number().int().min(1).max(20).optional(),
  })
  .strict()

const preferencesPatchSchema = z
  .object({
    skipRelease: z.string().max(140).optional(),
    clearSkip: z.string().max(140).optional(),
    remindRelease: z.string().max(140).optional(),
    remindAt: z.number().int().min(0).nullable().optional(),
    snooze: z.enum(['tomorrow', 'week']).optional(),
  })
  .strict()

const releaseTargetSchema = z
  .object({
    platform: z.enum(['linux', 'windows']),
    architecture: z.enum(['amd64', 'arm64']),
  })
  .strict()

const releaseDownloadSchema = z
  .object({
    architectures: z
      .array(z.enum(['amd64', 'arm64']))
      .min(1)
      .max(2)
      .optional(),
    platform: z.enum(['linux', 'windows']).optional(),
    platforms: z
      .array(z.enum(['linux', 'windows']))
      .min(1)
      .max(2)
      .optional(),
    targets: z.array(releaseTargetSchema).min(1).max(8).optional(),
    confirm: z.literal(true),
  })
  .strict()
  .refine((value) => Boolean(value.targets?.length || value.architectures?.length), {
    message: 'Select at least one release target or architecture',
  })

const prepareSchema = z
  .object({
    releaseId: z.string().min(1).max(200).optional(),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
    digest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    architecture: z.enum(['amd64', 'arm64']).optional(),
  })
  .strict()

const pinSchema = z.object({ pinned: z.boolean() }).strict()

const previewSchema = z
  .object({
    version: z.string().min(1).max(64),
    machineIds: z.array(z.string().min(1).max(128)).max(500).optional(),
  })
  .strict()

const applySchema = previewSchema.extend({
  canaryMachineId: z.string().min(1).max(128).nullable().optional(),
  stopOnFailure: z.boolean().default(true),
  previewFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  previewExpiresAt: z.number().int().min(0),
  name: z.string().trim().min(1).max(60).optional(),
})

function translate(error: unknown): never {
  if (error instanceof SoftwareUpdateError) {
    const status = error.status === 502 ? 503 : error.status
    throw new ApiError(status, error.code, error.message)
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

export function registerSoftwareUpdateRoutes(app: Hono<AppEnv>, deps: AppDependencies): void {
  const { services } = deps
  const updates = services.softwareUpdates
  app.get('/api/v1/software-updates/server', requireAdmin(), async (c) =>
    c.json(await coordinator(deps.config)),
  )
  app.post('/api/v1/software-updates/server', requireAdmin(), requireFreshSession(), async (c) => {
    try {
      const body = parseBody(request, await c.req.json())
      const actor = actorOf(c)
      const result = await coordinator(deps.config, { ...body, actor })
      services.audit.log(
        { type: 'user', id: actor },
        'software_updates.server.request',
        { type: 'server_update', id: body.id },
        { action: body.action, target: body.target, at: body.at },
      )
      return c.json(result, 202)
    } catch (error) {
      return translate(error)
    }
  })

  app.get('/api/v1/software-updates/preferences', (c) => c.json(updates.preferences(actorOf(c))))

  app.patch('/api/v1/software-updates/preferences', async (c) => {
    try {
      const body = parseBody(preferencesPatchSchema, await c.req.json()) as UpdatePreferencesPatch
      const actor = actorOf(c)
      return c.json(updates.updatePreferences(actor, body, actor))
    } catch (error) {
      return translate(error)
    }
  })

  app.post(
    '/api/v1/software-updates/releases/:component/:version/download',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      try {
        const component = c.req.param('component')
        if (component !== 'server' && component !== 'agent') {
          throw new SoftwareUpdateError(
            'invalid_component',
            'Release component must be server or agent',
            422,
          )
        }
        const body = parseBody(releaseDownloadSchema, await c.req.json())
        let targets = body.targets
        if (!targets && body.architectures) {
          const platforms = body.platforms ?? (body.platform ? [body.platform] : ['linux'])
          targets = body.architectures.flatMap((architecture) =>
            [...new Set(platforms)].map((platform) => ({ platform, architecture })),
          )
        }
        return c.json(
          updates.acquireRelease({
            component,
            version: c.req.param('version'),
            ...(body.architectures ? { architectures: body.architectures } : {}),
            ...(targets ? { targets } : {}),
            actor: actorOf(c),
          }),
          202,
        )
      } catch (error) {
        return translate(error)
      }
    },
  )

  app.post(
    '/api/v1/software-updates/server/prepare',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      try {
        const body = parseBody(prepareSchema, await c.req.json())
        const actor = actorOf(c)
        const hostArchitecture = process.arch === 'arm64' ? 'arm64' : 'amd64'
        const architecture = body.architecture ?? hostArchitecture
        if (architecture !== hostArchitecture) {
          throw new SoftwareUpdateError(
            'unsupported_architecture',
            `This host requires the ${hostArchitecture} release artifact`,
            422,
          )
        }
        const overview = updates.overview()
        if (overview.serverUpdate.state !== 'update_available') {
          throw new SoftwareUpdateError(
            'no_update_available',
            'No compatible newer server release is currently available',
            409,
          )
        }
        if (overview.serverUpdate.availableVersion !== body.version) {
          throw new SoftwareUpdateError(
            'stale_release',
            `The compatible server release changed to ${overview.serverUpdate.availableVersion ?? 'unknown'}. Refresh and review it again.`,
            409,
          )
        }
        const artifact = overview.serverUpdate.availableRelease?.artifacts.find(
          (item) => item.architecture === architecture && item.platform === 'linux',
        )
        const digest = body.digest ?? artifact?.checksum
        if (!digest) {
          throw new SoftwareUpdateError(
            'artifact_unavailable',
            `No verified ${architecture} artifact is available for server ${body.version}`,
            409,
          )
        }
        if (artifact && artifact.checksum !== digest) {
          throw new SoftwareUpdateError(
            'digest_mismatch',
            'The selected digest does not match the verified catalogue artifact',
            409,
          )
        }
        const plan = await prepareServerUpdate(deps.config, {
          releaseId: body.releaseId ?? overview.serverUpdate.availableReleaseId ?? undefined,
          version: body.version,
          digest,
          architecture,
          actor,
        })
        services.audit.log(
          { type: 'user', id: actor },
          'software_updates.server.prepare',
          { type: 'server_update_plan', id: body.version },
          { version: body.version, digest: body.digest, architecture: body.architecture },
        )
        return c.json({ plan }, 202)
      } catch (error) {
        return translate(error)
      }
    },
  )
  app.get('/api/v1/software-updates/overview', (c) => c.json(updates.overview()))

  app.get('/api/v1/software-updates/releases', (c) => c.json(updates.overview().releases))

  app.get('/api/v1/software-updates/settings', (c) => c.json(updates.settings.dto()))

  app.patch(
    '/api/v1/software-updates/settings',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      const body = parseBody(settingsPatchSchema, await c.req.json()) as UpdateSettingsPatch
      try {
        return c.json(updates.updateSettings(body, actorOf(c)))
      } catch (error) {
        return translate(error)
      }
    },
  )

  app.post('/api/v1/software-updates/check', requireAdmin(), async (c) => {
    try {
      const result = await updates.checkNow({ manual: true, actor: actorOf(c) })
      return c.json({ result, overview: updates.overview() })
    } catch (error) {
      return translate(error)
    }
  })

  app.post(
    '/api/v1/software-updates/import-local',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      try {
        return c.json(await updates.importLocal(actorOf(c)))
      } catch (error) {
        return translate(error)
      }
    },
  )

  app.post(
    '/api/v1/software-updates/artifacts/:id/download',
    requireAdmin(),
    requireFreshSession(),
    (c) => {
      try {
        return c.json(updates.queueDownload(c.req.param('id'), actorOf(c)), 202)
      } catch (error) {
        return translate(error)
      }
    },
  )

  app.post(
    '/api/v1/software-updates/artifacts/:id/cancel',
    requireAdmin(),
    requireFreshSession(),
    (c) => {
      try {
        return c.json(updates.cancelDownload(c.req.param('id'), actorOf(c)))
      } catch (error) {
        return translate(error)
      }
    },
  )

  app.post(
    '/api/v1/software-updates/artifacts/:id/retry',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      try {
        return c.json(await updates.retryDownload(c.req.param('id'), actorOf(c)), 202)
      } catch (error) {
        return translate(error)
      }
    },
  )

  app.post('/api/v1/software-updates/artifacts/:id/verify', requireAdmin(), (c) => {
    try {
      return c.json(updates.verifyDownload(c.req.param('id'), actorOf(c)))
    } catch (error) {
      return translate(error)
    }
  })

  app.post(
    '/api/v1/software-updates/artifacts/:id/pin',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      try {
        const body = parseBody(pinSchema, await c.req.json())
        return c.json(updates.pinArtifact(c.req.param('id'), body.pinned, actorOf(c)))
      } catch (error) {
        return translate(error)
      }
    },
  )

  app.delete(
    '/api/v1/software-updates/artifacts/:id',
    requireAdmin(),
    requireFreshSession(),
    (c) => {
      try {
        return c.json(updates.removeArtifact(c.req.param('id'), actorOf(c)))
      } catch (error) {
        return translate(error)
      }
    },
  )

  app.post(
    '/api/v1/software-updates/cache/enforce-retention',
    requireAdmin(),
    requireFreshSession(),
    (c) => {
      try {
        return c.json(updates.enforceRetention(actorOf(c)))
      } catch (error) {
        return translate(error)
      }
    },
  )

  app.post('/api/v1/software-updates/agent-updates/preview', requireAdmin(), async (c) => {
    try {
      const body = parseBody(previewSchema, await c.req.json())
      return c.json(updates.agentUpdatePreview(body))
    } catch (error) {
      return translate(error)
    }
  })

  app.post(
    '/api/v1/software-updates/agent-updates/apply',
    requireAdmin(),
    requireFreshSession(),
    async (c) => {
      try {
        const body = parseBody(applySchema, await c.req.json())
        const current = updates.agentUpdatePreview(
          {
            version: body.version,
            machineIds: body.machineIds,
          },
          body.previewExpiresAt,
        )
        if (body.previewExpiresAt < Date.now()) {
          throw new SoftwareUpdateError(
            'preview_expired',
            'The deployment preview expired. Refresh the preview and review the target machines again.',
            409,
          )
        }
        if (current.fingerprint !== body.previewFingerprint) {
          throw new SoftwareUpdateError(
            'stale_preview',
            'Machine eligibility or artifact availability changed after this preview was generated. Refresh the preview before starting the rollout.',
            409,
          )
        }
        if (!current.releaseInventoryId) {
          throw new SoftwareUpdateError(
            'release_not_ready',
            'Download and verify the agent artifact before starting a deployment rollout.',
            409,
          )
        }
        const eligibleTargets = current.targets.filter((t) => t.deploymentEligible && t.releaseId)
        const agentUpdateTargets = eligibleTargets.filter(
          (t) => t.platform === 'windows' && t.agentUpdateCapable,
        )
        const releaseByMachine = new Map(
          eligibleTargets
            .filter((t) => !(t.platform === 'windows' && t.agentUpdateCapable))
            .map((t) => [t.machineId, t.releaseId!]),
        )
        if (releaseByMachine.size === 0 && agentUpdateTargets.length === 0) {
          throw new SoftwareUpdateError(
            'no_eligible_machines',
            'None of the selected machines can receive this release',
            422,
          )
        }
        if (body.canaryMachineId && !releaseByMachine.has(body.canaryMachineId)) {
          throw new SoftwareUpdateError(
            'invalid_canary',
            'The canary must be an eligible Linux rollout target',
            422,
          )
        }
        const actor = actorOf(c)
        const agentUpdateRequests = agentUpdateTargets.map((target) => ({
          machineId: target.machineId,
          operation: 'update' as const,
          version: body.version,
          actor,
        }))
        // Validate every Windows target before creating the Linux rollout so
        // deterministic enqueue errors cannot leave a partial rollout behind.
        if (releaseByMachine.size > 0 && agentUpdateRequests.length > 0) {
          services.agentUpdates.validateJobs(agentUpdateRequests)
        }
        const rollout =
          releaseByMachine.size > 0
            ? await services.rollouts.create({
                name: body.name,
                releaseId: releaseByMachine.values().next().value ?? current.releaseInventoryId,
                releaseByMachine,
                machineIds: [...releaseByMachine.keys()],
                canaryMachineId: body.canaryMachineId ?? null,
                stopOnFailure: body.stopOnFailure,
                actor,
              })
            : null
        let agentUpdateJobs: ReturnType<typeof services.agentUpdates.enqueueJobs>
        try {
          // One transaction: either every Windows job/command exists or none do.
          agentUpdateJobs =
            agentUpdateRequests.length > 0
              ? services.agentUpdates.enqueueJobs(agentUpdateRequests)
              : []
        } catch (error) {
          if (rollout) {
            try {
              services.rollouts.cancel(rollout.id, actor)
            } catch (cancelError) {
              deps.logger.warn('software_updates.agent_updates.rollout_rollback_failed', {
                rolloutId: rollout.id,
                error: cancelError instanceof Error ? cancelError.message : String(cancelError),
              })
            }
          }
          throw error
        }
        services.audit.log(
          { type: 'user', id: actor, ip: c.get('clientIp') },
          'software_updates.agent_updates.apply',
          rollout
            ? { type: 'rollout', id: rollout.id }
            : { type: 'agent_update_job', id: agentUpdateJobs[0]?.id ?? null },
          {
            version: body.version,
            machines: body.machineIds?.length ?? current.targets.length,
            rolloutMachines: releaseByMachine.size,
            agentUpdateMachines: agentUpdateJobs.length,
          },
        )
        return c.json({ rollout, agentUpdateJobs, preview: current }, 201)
      } catch (error) {
        return translate(error)
      }
    },
  )
}
